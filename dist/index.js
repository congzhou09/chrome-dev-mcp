#!/usr/bin/env node
import CDP from 'chrome-remote-interface';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CONNECT_TIMEOUT_MS, TRANSITION_WAIT_TIMEOUT_MS } from './constants.js';
import { TIMED_OUT, withTimeout } from './timeout.js';
import { createServer } from './server.js';
import { chromeReportsNoRenderer, enableTarget, listPageTargets, probeVisible } from './targets.js';
let cdpClient = null;
let currentTargetId = null;
// Serialises every connection transition, and is also the shared promise that stops two
// callers from starting duplicate attempts.
//
// Serialising matters because a transition tears down `cdpClient` and builds a new one:
// two of them interleaving can leave a client that nobody holds a reference to but that is
// still open, with its Network listeners still feeding the one shared capture buffer —
// every request then lands in the buffer twice, and the duplicate that responseReceived
// does NOT update stays without status or headers forever.
let pending = null;
// Runs `work` after whatever transition is already in flight, never concurrently with it.
const queueTransition = (work) => {
    const predecessor = pending;
    const run = (async () => {
        // A failed predecessor must not poison the queue; each transition reports its own errors.
        // Neither must a WEDGED one. Every transition is internally time-bounded, so this is a
        // backstop rather than the main defence — but an unbounded wait here is what turns one
        // stuck tab into a dead server: `pending` never clears, getClient() hands that same
        // parked promise to every caller, and every tool needing a client times out, while
        // browser-level tools like list_tabs carry on working and hide the cause.
        if (predecessor) {
            const settled = await withTimeout(predecessor.catch(() => null), TRANSITION_WAIT_TIMEOUT_MS);
            if (settled === TIMED_OUT) {
                console.error('[chrome-dev-mcp] Previous connection transition is stuck — proceeding without it');
            }
        }
        return work();
    })();
    pending = run;
    // Only clear if nothing else has queued behind us in the meantime.
    const settle = () => {
        if (pending === run)
            pending = null;
    };
    run.then(settle, settle);
    return run;
};
// Created up here (not next to server.connect below) because connectToTarget needs the capture
// attaches, and connectToTarget can run before the transport is wired up.
const { server, attachNetwork, attachConsole } = createServer(getClient, switchToTarget, () => currentTargetId);
// Picks the visible tab, skipping any target whose renderer does not answer.
//
// The probe is bounded because an unresponsive target is a normal thing to find: Chrome is
// never assumed to start in a clean debugging state, and a renderer stuck in a synchronous
// loop or blocked on a modal answers no CDP command that the renderer handles. Falling back to the
// first page target unconditionally would hand back exactly such a tab and move the hang one layer
// down, so the fallback is the first target that actually answered.
//
// A tab with no renderer is skipped too. Connecting to such a tab reloads its page, and no caller
// asked for that tab.
async function findActivePageTargetId() {
    let firstResponsive;
    // One at a time, unlike list_tabs: the first visible tab ends the search.
    for (const target of await listPageTargets()) {
        const visible = await probeVisible(target.id);
        if (visible === undefined || visible === 'no-renderer') {
            const why = visible === undefined ? 'not responding' : 'has no renderer';
            console.error(`[chrome-dev-mcp] Target ${why}, skipped: ${target.url}`);
            continue;
        }
        firstResponsive ??= target.id;
        if (visible)
            return target.id;
    }
    return firstResponsive;
}
// `onNoRenderer` is called once Chrome reports that the target has no renderer, so the caller learns
// of the missing renderer even when connecting then fails.
async function connectToTarget(targetId, onNoRenderer) {
    const client = await CDP({ host: '127.0.0.1', port: 9222, target: targetId });
    let noRenderer = false;
    // Every enable is a round-trip the renderer has to answer, and a wedged one answers none of
    // them — including a target named explicitly through switch_tab, which never went through
    // findActivePageTargetId's probe. Bounded as a group so a bad target fails the connection
    // instead of parking it forever.
    //
    // A tab with no renderer is reloaded while connecting, as Chrome reloads a discarded tab once it
    // is selected (see enableTarget). The bound then also covers the wait for the reloaded page's
    // renderer.
    const ready = await withTimeout((async () => {
        noRenderer = await chromeReportsNoRenderer(client);
        if (noRenderer)
            onNoRenderer?.();
        await enableTarget(client, { attachNetwork, attachConsole }, noRenderer);
    })(), CONNECT_TIMEOUT_MS).catch(async (e) => {
        await client.close().catch(() => { });
        throw e;
    });
    if (ready === TIMED_OUT) {
        // Leaving it open would keep a half-enabled client feeding the shared capture buffer.
        await client.close().catch(() => { });
        throw new Error(noRenderer
            ? `target ${targetId} had no renderer, and its reloaded page did not respond within ${CONNECT_TIMEOUT_MS}ms`
            : `target ${targetId} did not respond within ${CONNECT_TIMEOUT_MS}ms (renderer busy, or blocked on a dialog?)`);
    }
    cdpClient = client;
    currentTargetId = targetId;
    console.error('[chrome-dev-mcp] Connected to Chrome');
    // Cleanup only: clear the reference so the next tool call triggers reconnect.
    // Debugger and network state reset happens in server.ts when it detects a new client.
    client.on('disconnect', () => {
        cdpClient = null;
        currentTargetId = null;
        console.error('[chrome-dev-mcp] Chrome disconnected — will reconnect on next tool call');
    });
    return client;
}
async function getClient() {
    if (cdpClient)
        return cdpClient;
    // Share whatever transition is in flight instead of racing it. If that is a switch_tab,
    // this call correctly ends up on the tab being switched to.
    if (pending)
        return pending;
    return queueTransition(async () => {
        try {
            const targetId = await findActivePageTargetId();
            if (targetId === undefined) {
                console.error('[chrome-dev-mcp] No responsive page target found in Chrome');
                return null;
            }
            return await connectToTarget(targetId);
        }
        catch (e) {
            console.error('[chrome-dev-mcp] Chrome unavailable:', e.message);
            return null;
        }
    });
}
async function switchToTarget(targetId) {
    let noRenderer = false;
    // Queued rather than run immediately: the eager connect from startup can still be in
    // flight with `cdpClient` not yet assigned, and closing before it lands would close
    // nothing and leave that client open on the old target.
    const client = await queueTransition(async () => {
        // Already on this target: hand back the live client instead of rebuilding. A rebuild
        // would reset the network capture buffer and the debugger state for nothing, and it
        // would pull the client out from under a concurrent caller still using it. A client
        // that actually died is already null here — the 'disconnect' handler clears it.
        if (cdpClient && currentTargetId === targetId)
            return cdpClient;
        if (cdpClient) {
            await cdpClient.close().catch(() => { });
            cdpClient = null;
            // Cleared together with the client: a failed switch below must not leave a targetId
            // that list_tabs would still report as the active tab.
            currentTargetId = null;
        }
        try {
            return await connectToTarget(targetId, () => {
                noRenderer = true;
            });
        }
        catch (e) {
            console.error('[chrome-dev-mcp] Failed to switch to target:', e.message);
            return null;
        }
    });
    return { client, noRenderer };
}
// Start MCP transport before attempting Chrome connection so Claude Code
// can always reach the server even when Chrome is not yet running.
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[chrome-dev-mcp] MCP server ready');
// Eagerly attempt first connection; failure is non-fatal.
await getClient();
