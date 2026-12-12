import { CONSOLE_STACK_MAP_TIMEOUT_MS, MAX_CONSOLE_LOGS, OWN_EXPRESSION, PAGE_COMMAND_TIMEOUT_MS, } from './constants.js';
import { releaseRemoteObject } from './remote-object.js';
import { exceptionText, formatArgs } from './console-text.js';
import { TIMED_OUT, withTimeout } from './timeout.js';
const framesOf = (stackTrace, depth) => {
    const frames = (stackTrace?.callFrames ?? []).slice(0, depth).map((f) => ({
        functionName: f.functionName || '(anonymous)',
        scriptId: f.scriptId || undefined,
        url: f.url ?? '',
        line0: f.lineNumber ?? 0,
        col0: f.columnNumber ?? 0,
    }));
    return frames.length ? frames : undefined;
};
// Which console.* calls are filed under which level; every other call is a log. How much stack an
// entry keeps: all of it for console.trace(), where the stack is the message; the frame that printed
// it for an error, warning or failed assertion, which is the frame DevTools links to; none for the
// rest, which would otherwise repeat the same stack on every line of a chatty page.
const CONSOLE_LEVEL = {
    error: 'error',
    assert: 'error',
    warning: 'warning',
    info: 'info',
    debug: 'debug',
};
const stackDepth = (type) => type === 'trace' ? Infinity : type === 'error' || type === 'warning' || type === 'assert' ? 1 : 0;
const LOG_LEVEL = { verbose: 'debug', info: 'info', warning: 'warning', error: 'error' };
export function createConsoleCapture(debuggerSession) {
    const entries = [];
    let loadGeneration = 1;
    let registeredOnClient = null;
    let attaching = Promise.resolve();
    // The Runtime.evaluate of performance.timeOrigin not answered yet. A read() waits for it rather than send another.
    let checking = null;
    // Log.enable: whether it has succeeded on the current CDP client, why it failed last, and the one
    // not answered yet, which a read() waits for rather than send another.
    let logLive = false;
    let logFailure;
    let logEnabling = null;
    // Kept in time order rather than arrival order. Runtime and Log each hand over their history in
    // a burst of their own, so arrival order would put all of one domain's history after the other's.
    const push = (entry) => {
        let at = entries.length;
        while (at > 0 && entries[at - 1].time > entry.time)
            at--;
        entries.splice(at, 0, entry);
        if (entries.length > MAX_CONSOLE_LOGS)
            entries.shift();
        // Mapped now, while the scripts the frames point into are still loaded. Nothing waits for it.
        void mapStack(entry);
    };
    const isCurrent = (entry) => entry.load === loadGeneration;
    // Mapped through the debugger session's source maps. The debugger session knows a script only once it has
    // attached and Chrome has reported the script to it. So mapping is retried on every read for frames
    // still unmapped, and a frame in a script without a source map costs a lookup each time.
    //
    // Nothing is mapped until the debugger session has attached to this capture's client. Until then, the
    // scripts the debugger session knows may be another tab's, under the same scriptIds.
    //
    // Only an entry of the document showing now is mapped. A scriptId names a script only within one
    // renderer, and a cross-site navigation moves the tab to a new renderer, whose scriptIds can repeat
    // the old ones. Mapping a frame of an earlier document could then map it into a script of the
    // current one: a wrong position, given as if it were right. A frame of an earlier document that
    // was not mapped while its document showed is returned at its position in the loaded script.
    const mapStack = (entry) => {
        if (entry.mapping)
            return entry.mapping;
        const client = registeredOnClient;
        const todo = (entry.frames ?? []).filter((f) => !f.mapped && f.scriptId);
        if (!client || !todo.length || !isCurrent(entry) || !debuggerSession.isAttachedTo(client))
            return Promise.resolve();
        entry.mapping = Promise.all(todo.map(async (f) => {
            const at = await debuggerSession.describeLocation(f.scriptId, f.line0, f.col0).catch(() => null);
            if (at?.source !== undefined) {
                f.mapped = { url: at.source, lineNumber: at.sourceLine, columnNumber: at.sourceColumn };
            }
        })).then(() => {
            entry.mapping = undefined;
        });
        return entry.mapping;
    };
    const attachTo = async (client) => {
        entries.length = 0;
        loadGeneration = 1;
        checking = null;
        logLive = false;
        logFailure = undefined;
        logEnabling = null;
        let runtimeLive = false;
        // Live output belongs to the document showing now. History is filed under it too, until
        // checkHistory has compared the history with the time origin (see the file header).
        const filed = (live) => live ? { load: loadGeneration } : { load: loadGeneration, unchecked: true };
        client.Runtime.on('consoleAPICalled', (event) => {
            const args = event.args ?? [];
            const type = event.type;
            let text = formatArgs(args);
            for (const arg of args)
                releaseRemoteObject(client, arg);
            // Closes a console.group(); it prints nothing.
            if (type === 'endGroup')
                return;
            if (type === 'assert')
                text = text ? `Assertion failed: ${text}` : 'Assertion failed';
            push({
                time: event.timestamp ?? Date.now(),
                type: CONSOLE_LEVEL[type] ?? 'log',
                text,
                ...filed(runtimeLive),
                frames: framesOf(event.stackTrace, stackDepth(type)),
            });
        });
        client.Runtime.on('exceptionThrown', (event) => {
            const d = event.exceptionDetails ?? {};
            const text = exceptionText(d);
            releaseRemoteObject(client, d.exception);
            // A script that fails to compile has no stack, only the position of the error, which stands in for
            // the stack. An exception thrown before the connection has no stack either (see exceptionText), but
            // its text carries the stack lines, function names included, so no frame is made up for it.
            const stackInText = /\n\s+at /.test(d.exception?.description ?? '');
            const frames = framesOf(d.stackTrace, Infinity) ??
                (d.url && !stackInText
                    ? [
                        {
                            functionName: '(anonymous)',
                            scriptId: d.scriptId,
                            url: d.url,
                            line0: d.lineNumber ?? 0,
                            col0: d.columnNumber ?? 0,
                        },
                    ]
                    : undefined);
            push({
                time: event.timestamp ?? Date.now(),
                type: 'exception',
                text,
                ...filed(runtimeLive),
                exceptionId: d.exceptionId,
                frames,
            });
        });
        // A rejection that the page handles after all, after Chrome reported it as unhandled. DevTools
        // removes the message, and so does this.
        client.Runtime.on('exceptionRevoked', (event) => {
            const at = entries.findIndex((e) => e.exceptionId === event.exceptionId);
            if (at >= 0)
                entries.splice(at, 1);
        });
        client.Log.on('entryAdded', (event) => {
            const e = event.entry ?? {};
            // Some of Chrome's own messages name objects, as "%o" in the text with the objects in `args`
            // ("[DOM] Found 2 elements with non-unique id #email: %o %o").
            const args = e.args ?? [];
            let text = args.length ? formatArgs([{ type: 'string', value: e.text ?? '' }, ...args]) : (e.text ?? '');
            for (const arg of args)
                releaseRemoteObject(client, arg);
            // The URL is not part of the text of "Failed to load resource: …", and it is what the message is about.
            if (e.url && !text.includes(e.url))
                text = `${text} (${e.url})`;
            push({
                time: e.timestamp ?? Date.now(),
                type: LOG_LEVEL[e.level] ?? 'log',
                text,
                ...filed(logLive),
                frames: framesOf(e.stackTrace, 1),
            });
        });
        // One generation per main-frame navigation, a reload included. Subframes are ignored: an iframe
        // swapping does not make the page's own output stale. (Page.enable is sent by enableTarget.)
        client.Page.on('frameNavigated', (event) => {
            if (!event?.frame || event.frame.parentId)
                return;
            loadGeneration++;
        });
        const log = enableLog(client);
        await client.Runtime.enable();
        runtimeLive = true;
        const logFailed = await log;
        if (logFailed !== undefined)
            console.error('[chrome-dev-mcp] Log.enable failed, sent again on read:', logFailed);
        // Not awaited: the connection does not wait on it (see the file header).
        void checkHistory(client);
    };
    // Resolves to why Log.enable failed, or to undefined once it has succeeded.
    const enableLog = (client) => {
        if (logEnabling)
            return logEnabling;
        const enabling = client.Log.enable()
            .then(() => undefined, (e) => e.message)
            .then((failure) => {
            if (logEnabling === enabling)
                logEnabling = null;
            if (registeredOnClient === client) {
                logFailure = failure;
                logLive = failure === undefined;
            }
            return failure;
        });
        logEnabling = enabling;
        return enabling;
    };
    // Files the history that is older than the time origin under an earlier document (see the file
    // header). When Runtime.evaluate fails, the history stays unchecked, the promise resolves to the
    // reason, and the next read() sends Runtime.evaluate again.
    const checkHistory = (client) => {
        if (checking)
            return checking;
        const check = client.Runtime.evaluate({
            expression: 'performance.timeOrigin',
            returnByValue: true,
            ...OWN_EXPRESSION,
        })
            .then((answer) => {
            const origin = answer?.result?.value;
            if (typeof origin === 'number')
                return origin;
            return answer?.exceptionDetails?.exception?.description ?? 'performance.timeOrigin is not a number';
        }, (e) => e.message)
            .then((origin) => {
            if (checking === check)
                checking = null;
            if (typeof origin === 'string')
                return origin;
            if (registeredOnClient !== client)
                return undefined;
            for (const e of entries) {
                if (!e.unchecked)
                    continue;
                e.unchecked = undefined;
                if (e.time < origin)
                    e.load = 0;
            }
            return undefined;
        });
        checking = check;
        return check;
    };
    return {
        attach(client) {
            // Synchronous up to attachTo's first await, so the listeners are registered before
            // Runtime.enable is sent, and a concurrent caller finds this attach started.
            if (registeredOnClient !== client) {
                registeredOnClient = client;
                attaching = attachTo(client);
            }
            return attaching;
        },
        async read({ limit, level, since = 'earlier-page-load' }) {
            // Sent again before the history check, so that the check covers the history it hands over.
            let logDomainMissing;
            if (registeredOnClient && logFailure !== undefined) {
                const failed = await withTimeout(enableLog(registeredOnClient), PAGE_COMMAND_TIMEOUT_MS);
                if (failed === TIMED_OUT)
                    logDomainMissing = `Log.enable did not answer within ${PAGE_COMMAND_TIMEOUT_MS}ms`;
                else if (failed !== undefined)
                    logDomainMissing = `Log.enable failed (${failed})`;
            }
            if (registeredOnClient && entries.some((e) => e.unchecked && isCurrent(e))) {
                const failed = await withTimeout(checkHistory(registeredOnClient), PAGE_COMMAND_TIMEOUT_MS);
                if (failed === TIMED_OUT)
                    return { historyUnchecked: TIMED_OUT };
                if (failed !== undefined)
                    return { historyUnchecked: failed };
            }
            // Filtering before the slice is the point of `since`: `limit` would otherwise be spent on a
            // replaced page. Which document is current is taken now, so a navigation during the wait
            // below cannot relabel what was selected.
            const selected = entries
                .filter((e) => (since === 'current-page-load' ? isCurrent(e) : true) && (level ? e.type === level : true))
                .slice(-limit)
                .map((e) => ({ e, current: isCurrent(e) }));
            const mapping = await withTimeout(Promise.all(selected.map(({ e }) => mapStack(e))), CONSOLE_STACK_MAP_TIMEOUT_MS);
            // Only what is NOT from the page as it stands now gets marked, so an unmarked entry is current.
            const logs = selected.map(({ e, current }) => ({
                timestamp: new Date(e.time).toISOString(),
                type: e.type,
                text: e.text,
                ...(!current && { from: 'earlier-page-load' }),
                ...(e.frames && {
                    stackTrace: e.frames.map((f) => ({
                        functionName: f.functionName,
                        ...(f.mapped ?? { url: f.url, lineNumber: f.line0 + 1, columnNumber: f.col0 + 1 }),
                    })),
                }),
            }));
            return { logs, stillMapping: mapping === TIMED_OUT, ...(logDomainMissing && { logDomainMissing }) };
        },
        clear() {
            const dropped = entries.length;
            entries.length = 0;
            return dropped;
        },
    };
}
