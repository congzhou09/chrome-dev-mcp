import { randomBytes } from 'crypto';
import { PAGE_COMMAND_TIMEOUT_MS } from './constants.js';
import { createSourceMapResolver, withoutQuery } from './sourcemap.js';
import { TIMED_OUT, withTimeout } from './timeout.js';
export function createDebuggerSession() {
    const debuggerState = {
        paused: false,
        callFrames: [],
        pauseReason: '',
        hitBreakpoints: [],
    };
    // breakpointId -> human-readable label ("url:line")
    const activeBreakpoints = new Map();
    // breakpointId -> every Chrome breakpoint behind it, and back.
    const breakpointGroups = new Map();
    const groupOf = new Map();
    // The ids callers get are this debugger session's own, never Chrome's. Chrome names a breakpoint by its
    // place — url, lineNumber 2 and columnNumber 0 are "br:1:2:0:<url>" every time (measured, Chrome
    // 156) — so one set where an earlier one was gets that one's id back, while the earlier one may
    // still answer to it: a dropped one is still reported and named under its id, and a followed one
    // keeps its id while its Chrome breakpoint moves to a new copy.
    //
    // Never reset, attach() included: an id a caller still holds from before a tab switch must not
    // name a breakpoint set after it. The tag does the same across restarts of this server.
    const idTag = randomBytes(2).toString('hex');
    let idCount = 0;
    const watched = new Map();
    // A dropped breakpoint's label, kept so a pause already on it can still be named.
    const droppedLabels = new Map();
    let pendingDrops = [];
    // One check at a time, in arrival order: a hot update followed by a reload is two copies, and
    // the second has to be judged against what the first left behind.
    let sourceChecks = Promise.resolve();
    const sourceMaps = createSourceMapResolver();
    // Track which client the event listeners are registered on.
    // When getClient() returns a different instance (reconnect), we re-register
    // and reset stale debugger state — this is the "reconnect cleanup" point.
    let registeredOnClient = null;
    // The attach under way on registeredOnClient, or finished. Every caller waits on this one.
    let attaching = Promise.resolve();
    // The client whose attach finished, until another attach starts.
    let attachedClient = null;
    // What that attach registered on registeredOnClient. Being this list is also what makes an
    // attach the current one (see attach).
    let listening = [];
    const labelOf = (bp) => {
        const first = bp.placements[0];
        return `${bp.display}:${first.sourceLine} → ${first.url}:${first.lineNumber + 1}`;
    };
    const fingerprintOf = (scriptId, file) => file.content ?? `hash:${sourceMaps.scriptHash(scriptId) ?? ''}`;
    const drop = async (client, bp, reason) => {
        const location = activeBreakpoints.get(bp.id) ?? labelOf(bp);
        watched.delete(bp.id);
        activeBreakpoints.delete(bp.id);
        // groupOf keeps its entries: a pause that already landed on one of these still has to be named.
        breakpointGroups.delete(bp.id);
        droppedLabels.set(bp.id, location);
        pendingDrops.push({ breakpointId: bp.id, location, reason });
        for (const { chromeId } of bp.placements) {
            await client.Debugger.removeBreakpoint({ breakpointId: chromeId }).catch(() => { });
        }
    };
    // A new copy of a script that watched breakpoints were placed in: Vite's "App.tsx?t=…" after a
    // hot update, or the same URL after a reload.
    //
    // This runs right as Chrome parses the copy, but the copy runs at the same time, so code it
    // executes on the spot can reach a stale breakpoint before it is removed. That pause is not
    // prevented — it is named: scriptParsed always arrives ahead of it, so by the time a tool
    // reports the pause, the drop is known (see droppedHitNote).
    const recheck = async (client, script, base, ids) => {
        for (const id of ids) {
            const bp = watched.get(id);
            const placement = bp?.placements.find((p) => p.base === base);
            if (!bp || !placement || registeredOnClient !== client)
                continue;
            const file = await sourceMaps.fileIn(script.scriptId, bp.key);
            if (!file) {
                await drop(client, bp, `${bp.display} is no longer part of ${script.url}`);
                continue;
            }
            if (fingerprintOf(script.scriptId, file) !== placement.fingerprint) {
                await drop(client, bp, `${bp.display} changed since this breakpoint was set`);
                continue;
            }
            const at = await sourceMaps.positionIn(script.scriptId, file.source, placement.sourceLine, bp.column);
            if (!at) {
                await drop(client, bp, `${bp.display} has no code at line ${placement.sourceLine} in ${script.url}`);
                continue;
            }
            if (script.url === placement.url &&
                at.lineNumber === placement.lineNumber &&
                at.columnNumber === placement.columnNumber) {
                // Chrome's own URL breakpoint already bound to this copy, at the same spot.
                placement.scriptId = script.scriptId;
                continue;
            }
            // The same file, unchanged, at a new URL or laid out differently: follow it there.
            try {
                const placed = await client.Debugger.setBreakpointByUrl({
                    url: script.url,
                    lineNumber: at.lineNumber,
                    ...(at.columnNumber !== undefined && { columnNumber: at.columnNumber }),
                    ...(bp.condition && { condition: bp.condition }),
                });
                await client.Debugger.removeBreakpoint({ breakpointId: placement.chromeId }).catch(() => { });
                Object.assign(placement, {
                    chromeId: placed.breakpointId,
                    scriptId: script.scriptId,
                    url: script.url,
                    lineNumber: at.lineNumber,
                    columnNumber: at.columnNumber,
                });
                groupOf.set(placed.breakpointId, id);
                breakpointGroups.set(id, bp.placements.map((p) => p.chromeId));
                activeBreakpoints.set(id, labelOf(bp));
            }
            catch (e) {
                await drop(client, bp, `${bp.display} could not be placed in its new copy at ${script.url}: ${e.message}`);
            }
        }
    };
    const followSourceBreakpoints = (client, script) => {
        const base = withoutQuery(script.url);
        const ids = [...watched.values()]
            .filter((bp) => bp.placements.some((p) => p.base === base && p.scriptId !== script.scriptId))
            .map((bp) => bp.id);
        if (!ids.length)
            return;
        sourceChecks = sourceChecks
            .then(() => recheck(client, script, base, ids))
            .catch((e) => console.error('[chrome-dev-mcp] Following a source breakpoint failed:', e.message));
    };
    const clearPauseRecord = () => {
        debuggerState.paused = false;
        debuggerState.callFrames = [];
        debuggerState.pauseReason = '';
        debuggerState.hitBreakpoints = [];
    };
    // The attach itself. Every listener it registers is recorded in `registered`, so that it can be
    // taken off again: when Chrome refuses the attach, or when the debugger session moves to another client
    // (see attach below).
    const attachTo = async (client, registered) => {
        const listen = (domain, event, handler) => {
            client[domain].on(event, handler);
            registered.push([`${domain}.${event}`, handler]);
        };
        // Reset stale state from the previous Chrome session.
        //
        // Do NOT add the network or console buffer here. This function runs lazily on the first
        // debugger tool call, which can be minutes after connect — clearing either buffer at that
        // point would discard everything captured since connect. Each capture resets itself when it
        // attaches to a new client.
        clearPauseRecord();
        activeBreakpoints.clear();
        breakpointGroups.clear();
        groupOf.clear();
        watched.clear();
        droppedLabels.clear();
        pendingDrops = [];
        sourceChecks = Promise.resolve();
        sourceMaps.reset();
        // A main-frame navigation ends any pause, and this is the only signal that it did. Subframes
        // are ignored. (Page.enable is issued at connect time, by enableTarget in targets.ts.)
        //
        // Navigating away from a paused document — the toolbar reload button, F5 in DevTools, or
        // Page.reload / Page.navigate from any CDP session — discards the pause WITHOUT a
        // Debugger.resumed (measured, Chrome 154: only executionContextsCleared, frameNavigated
        // and loadEventFired follow). Only a navigation the page's own script starts, such as
        // location.reload() via evaluate, resumes first. Without this the state would keep
        // reporting call frames of a document that no longer exists. A breakpoint the new
        // document hits arrives as a fresh Debugger.paused after this event, so it is not lost.
        listen('Page', 'frameNavigated', (event) => {
            if (!event?.frame || event.frame.parentId)
                return;
            clearPauseRecord();
        });
        listen('Debugger', 'scriptParsed', (event) => {
            if (!event.url)
                return;
            sourceMaps.registerScript(event);
            followSourceBreakpoints(client, event);
        });
        // A destroyed context's scripts are gone, and keeping them would let set_breakpoint place a
        // source position in a page that is no longer there. A navigation clears every context
        // before the new document parses anything — measured, Chrome 155: executionContextsCleared,
        // frameNavigated, executionContextCreated, then the first scriptParsed — so dropping
        // everything here never takes a script of the new page with it.
        listen('Runtime', 'executionContextsCleared', () => sourceMaps.dropContext());
        listen('Runtime', 'executionContextDestroyed', (event) => {
            if (event?.executionContextId != null)
                sourceMaps.dropContext(event.executionContextId);
        });
        listen('Debugger', 'paused', (event) => {
            debuggerState.paused = true;
            debuggerState.callFrames = event.callFrames;
            debuggerState.pauseReason = event.reason;
            debuggerState.hitBreakpoints = event.hitBreakpoints ?? [];
        });
        listen('Debugger', 'resumed', clearPauseRecord);
        // Set up a one-time listener BEFORE enable so Chrome's initial 'paused' event
        // (if execution is already stopped) is caught and updates debuggerState.
        const initialPauseSettled = new Promise((resolve) => {
            const timer = setTimeout(resolve, 200);
            client.once('Debugger.paused', () => {
                clearTimeout(timer);
                resolve();
            });
        });
        // First-ever enable for this client — Chrome fires 'paused' here if already stopped.
        await client.Debugger.enable({});
        await initialPauseSettled;
    };
    // Takes off what an attach registered. By name, not through what `.on` returned: that is typed
    // void, and is a function that unsubscribes only by the current implementation, which could
    // change it without breaking anything it promises.
    const unlisten = (client, registered) => {
        const emitter = client;
        for (const [event, handler] of registered)
            emitter.removeListener(event, handler);
    };
    // Shared, and bounded.
    //
    // Shared because a call that arrives while another is attaching has to wait for it. Returning
    // early, it would send Debugger commands ahead of Debugger.enable, which Chrome refuses ("Debugger
    // agent is not enabled"), and read a pause record that cannot have filled yet — a pause already
    // in place would read as `paused: false`. Two tool calls issued together are enough to hit it.
    //
    // Bounded because a renderer held by a modal dialog does not answer Debugger.enable until the
    // dialog is closed, and a shared attach without a bound would park every caller at once. A
    // paused renderer answers straight away, and so did one in a synchronous loop. Measured,
    // Chrome 156, a fresh CDP session each time:
    //
    //   page                                          Debugger.enable
    //   Vite + React dev page                              64ms
    //   1000 console entries, 2000 scripts                194ms
    //   the same, paused at a `debugger` statement        145ms   paused event with it
    //   the same, in a 3000ms synchronous loop            119ms
    //   an alert() open                                   no answer in 3000ms; 12ms once dismissed
    //
    // So a caller that gives up cancels nothing: the attach finishes by itself once the dialog is
    // closed, and a retry then succeeds. PAGE_COMMAND_TIMEOUT_MS is ~20x the slowest healthy
    // attach, the 200ms look for a pause already in place included.
    const attach = async (client) => {
        // Synchronous up to the await, so that a concurrent caller always finds this attach started.
        if (registeredOnClient !== client) {
            // The client left behind comes off first. Today that changes nothing — index.ts closes a
            // client before it connects another, and a closed one emits nothing — but it keeps the
            // debugger session from depending on that: a client still alive would go on writing into state the
            // new one owns, and one attached again later would have every listener twice.
            if (registeredOnClient)
                unlisten(registeredOnClient, listening);
            registeredOnClient = client;
            attachedClient = null;
            const registered = [];
            listening = registered;
            attaching = attachTo(client, registered);
            attaching.then(() => {
                if (listening === registered)
                    attachedClient = client;
            }, () => { });
            // A refused attach is undone rather than kept, so the next call starts over instead of
            // finding a debugger session that looks attached with no debugger behind it. Chrome refuses
            // Debugger.enable while script execution is disabled ("Script execution is prohibited",
            // measured, Chrome 156), and the same CDP session takes it once execution is back on.
            attaching.catch(() => {
                // Taken over before it failed, and taken off then.
                if (listening !== registered)
                    return;
                registeredOnClient = null;
                unlisten(client, registered);
            });
        }
        return (await withTimeout(attaching, PAGE_COMMAND_TIMEOUT_MS)) !== TIMED_OUT;
    };
    return {
        attach,
        isAttachedTo: (client) => registeredOnClient === client,
        hasAttached: (client) => attachedClient === client,
        get state() {
            return debuggerState;
        },
        get breakpoints() {
            return activeBreakpoints;
        },
        addBreakpoint(label, chromeIds) {
            const id = `${idTag}-${++idCount}`;
            activeBreakpoints.set(id, label);
            breakpointGroups.set(id, chromeIds);
            // Replaces whatever an earlier breakpoint at the same place left here.
            for (const chromeId of chromeIds)
                groupOf.set(chromeId, id);
            return id;
        },
        chromeBreakpointIds: (id) => breakpointGroups.get(id) ?? [],
        removeBreakpoint(id) {
            // Every entry pointing at `id`, not just its current group: those of the copies it was
            // followed out of, and all of them once it was dropped, are still here.
            for (const [chromeId, owner] of groupOf)
                if (owner === id)
                    groupOf.delete(chromeId);
            breakpointGroups.delete(id);
            watched.delete(id);
            const wasDropped = droppedLabels.delete(id);
            return activeBreakpoints.delete(id) || wasDropped;
        },
        breakpointIdFor: (chromeId) => groupOf.get(chromeId) ?? chromeId,
        async watchSourceBreakpoint(id, { key, display, column, condition, placements }) {
            const followed = await Promise.all(placements.map(async (placement) => {
                const file = await sourceMaps.fileIn(placement.scriptId, key);
                return {
                    ...placement,
                    base: withoutQuery(placement.url),
                    fingerprint: file
                        ? fingerprintOf(placement.scriptId, file)
                        : `hash:${sourceMaps.scriptHash(placement.scriptId) ?? ''}`,
                };
            }));
            watched.set(id, { id, key, display, column, condition, placements: followed });
        },
        settleSourceChecks: () => sourceChecks,
        takeDroppedBreakpoints() {
            const dropped = pendingDrops;
            pendingDrops = [];
            return dropped;
        },
        droppedHitNote() {
            const hits = [
                ...new Set(debuggerState.hitBreakpoints.map((chromeId) => groupOf.get(chromeId) ?? chromeId)),
            ].filter((id) => droppedLabels.has(id));
            if (!hits.length)
                return undefined;
            const named = hits.map((id) => `${id} (${droppedLabels.get(id)})`).join(', ');
            return (`Stopped on ${named}, dropped because its file changed after it was set: this may not be the ` +
                'statement it was set on. Set it again on the line you mean.');
        },
        formatCallStack: () => Promise.all(debuggerState.callFrames.map(async (frame, index) => {
            const line0 = frame.location.lineNumber;
            const col = frame.location.columnNumber ?? 0;
            const orig = await sourceMaps.resolve(frame.location.scriptId, line0, col);
            // Looked up by scriptId, not read off the frame: CallFrame.url is deprecated, and
            // Chrome 155 sends it empty (measured), which left every frame of a script without a
            // source map with no url at all.
            const scriptUrl = sourceMaps.scriptUrl(frame.location.scriptId) ?? frame.url;
            return {
                index,
                functionName: frame.functionName || '(anonymous)',
                url: orig?.source ?? scriptUrl,
                lineNumber: orig?.line ?? line0 + 1,
                columnNumber: (orig?.column ?? col) + 1,
                ...(orig && { compiledUrl: scriptUrl, compiledLine: line0 + 1, compiledColumn: col + 1 }),
                scopeTypes: (frame.scopeChain ?? []).map((s) => s.type),
            };
        })),
        locateSource: (path, line, column) => sourceMaps.locate(path, line, column),
        async describeLocation(scriptId, line0, col0) {
            const orig = await sourceMaps.resolve(scriptId, line0, col0);
            return {
                url: sourceMaps.scriptUrl(scriptId) ?? '',
                lineNumber: line0 + 1,
                columnNumber: col0 + 1,
                ...(orig && { source: orig.source, sourceLine: orig.line, sourceColumn: orig.column + 1 }),
            };
        },
        waitForNextPause: (client, timeoutMs) => new Promise((resolve) => {
            const emitter = client;
            const onPaused = () => {
                clearTimeout(timer);
                resolve(true);
            };
            // Taken off when nothing came. pause_execution times out on every idle page, and a
            // listener left behind each time would stay on the client for as long as it lives.
            const timer = setTimeout(() => {
                emitter.removeListener('Debugger.paused', onPaused);
                resolve(false);
            }, timeoutMs);
            emitter.once('Debugger.paused', onPaused);
        }),
    };
}
