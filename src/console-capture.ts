import CDP from 'chrome-remote-interface';
import {
  CONSOLE_STACK_MAP_TIMEOUT_MS,
  MAX_CONSOLE_LOGS,
  OWN_EXPRESSION,
  PAGE_COMMAND_TIMEOUT_MS,
} from './constants.js';
import type { DebuggerSession } from './debugger-session.js';
import { releaseRemoteObject } from './remote-object.js';
import { exceptionText, formatArgs } from './console-text.js';
import { TIMED_OUT, withTimeout } from './timeout.js';
import type { ConsoleEntry } from './types.js';

// Console capture: console.* calls and uncaught exceptions from Runtime, and the messages Chrome
// itself writes to the console (a failed resource load, for example) from Log.
//
// Why these domains and not Console. Console.messageAdded carries only console.* calls: V8 skips
// every other message when it reports to the Console domain (src/inspector/v8-console-agent-impl.cc,
// the `origin() != V8MessageOrigin::kConsole` check). Measured, Chrome 157, before the connection
// and after it:
// - An uncaught exception and an unhandled rejection reached Runtime.exceptionThrown, and never
//   Console.messageAdded.
// - A failed image load reached only Log.entryAdded.
// Console.messageAdded also carries no time. All three events used here carry one.
//
// Attached at connect time, by enableTarget (targets.ts), because each domain hands over the history
// it holds only when it is enabled:
// - Runtime.enable reports every console.* call and exception that V8 still holds, before it
//   answers. V8 tests assert it: test/inspector/runtime/console-message-before-enable.js and
//   exceptionthrown-on-connect.js. A second Runtime.enable on the same connection reports nothing
//   (measured, Chrome 157), so the listeners have to be in place before the first one, which
//   enableTarget sends at connect.
// - Log.enable "sends the entries collected so far" (protocol documentation). When Log.enable fails,
//   read() sends it again and reports Chrome's own messages as missing until it succeeds. A
//   Log.enable that succeeds later hands over the entries collected by then, so they are not lost.
//   Only Runtime.enable failing fails the connection: the debugger needs Runtime's events too.
// Each new connection to a tab gets the history again, the entries clear() dropped included.
// Measured, Chrome 159: a connection opened after an earlier one to the same tab had closed got both
// domains' history, the earlier connection's live output, and what the page logged while no
// connection was open.
// Each entry's time is when the page produced it, for the history too. The protocol documentation
// defines the three timestamps that way, all of them stable: "Call timestamp."
// (Runtime.consoleAPICalled), "Timestamp of the exception." (Runtime.exceptionThrown), "Timestamp
// when this entry was added." (Log.LogEntry). Measured, Chrome 157: a message logged 1349ms before
// the connection arrived with a timestamp 1349ms old.
//
// Which document an entry came from. Measured, Chrome 157: after a reload, and after a navigation
// to another document, both Runtime and Log handed over only the history of the document showing
// at connect. Nothing documents that, so each history entry is checked against the time origin of
// the document showing at connect, its performance.timeOrigin: an entry older than that came from an
// earlier document, and is filed under it.
// - The time origin is when the navigation that created the document started (HTML standard), so
//   every entry of that document is newer, its iframes' entries included.
// - The execution context an entry names cannot tell the two apart. V8 keeps the messages of a
//   context that was destroyed, with the context id set to 0 (V8ConsoleMessage::contextDestroyed),
//   and the context of an iframe that reloaded is destroyed just as an earlier document's is.
// - performance.timeOrigin is evaluated in the page once both enables have answered, without the
//   connection waiting for it. read() waits up to PAGE_COMMAND_TIMEOUT_MS for the answer before it
//   selects entries. An entry not compared with the time origin could be filed under the wrong
//   document, so read() returns no entries, and says why, in two cases: Runtime.evaluate failed, or
//   it did not answer in time. The next read() sends a new Runtime.evaluate if the last one failed,
//   and waits for the same one if it has not answered yet.
// - History that arrived while an earlier document was showing is not current either way, so read()
//   neither waits for the check nor fails without it.
// - performance.timeOrigin is derived from the monotonic clock and may drift from the wall clock that
//   the timestamps use (see get_page_info in tools/page.ts). Drift can misfile only an entry produced
//   around the time of the navigation.
// A live entry belongs to the document showing when it arrives. An entry is history when it arrives
// before its own domain's enable has answered: V8RuntimeAgentImpl::enable reports the history before
// it returns, and Chrome 157 measured the same for both domains. History is filed under the document
// showing when it arrives, and then checked as above. That is the document showing at connect, unless
// the history comes from a Log.enable sent again later. If that order changed, history arriving late
// would be taken for live output, and filed under the document showing then without the check above.
//
// Every argument Chrome sends with a console.* call or an exception is a remote object. Chrome keeps
// the object alive in the page until this connection releases it or closes. Each argument is turned
// into text and released at once. Otherwise the page could not free any object it ever logged for as
// long as the connection lasts.

export interface ConsoleCapture {
  /**
   * Registers the listeners, then enables Runtime and Log. The caller must not send Runtime.enable
   * itself: Chrome hands over the console history only for the first Runtime.enable on a connection,
   * and the listeners must exist by then. Rejects when Runtime.enable fails, and not when Log.enable
   * fails (see the file header). Idempotent per CDP client; a new CDP client discards the entries
   * captured on the previous one.
   */
  attach(client: CDP.Client): Promise<void>;

  /**
   * `logs` oldest first, with stack traces source-mapped where that finished within
   * CONSOLE_STACK_MAP_TIMEOUT_MS. `stillMapping` is true when it did not finish for some of them.
   * `logDomainMissing` says why Chrome's own messages are missing: the Log.enable this read() sent
   * again failed, or did not answer within PAGE_COMMAND_TIMEOUT_MS.
   *
   * `historyUnchecked` instead when the history handed over at connect could not be checked
   * against the time origin (see the file header): TIMED_OUT when the page did not answer within
   * PAGE_COMMAND_TIMEOUT_MS, or the reason Runtime.evaluate failed.
   */
  read(opts: {
    limit: number;
    level?: string;
    /** `earlier-page-load` includes the documents this tab showed before the current one. */
    since?: 'earlier-page-load' | 'current-page-load';
  }): Promise<
    | { logs: ConsoleEntry[]; stillMapping: boolean; logDomainMissing?: string }
    | { historyUnchecked: typeof TIMED_OUT | string }
  >;

  /** Drops every buffered entry. Returns how many were dropped. */
  clear(): number;
}

/** A stack frame as captured: where it is in the loaded script, and in the original file once mapped. */
type Frame = {
  functionName: string;
  scriptId?: string;
  url: string;
  line0: number;
  col0: number;
  mapped?: { url: string; lineNumber: number; columnNumber: number };
};

type Stored = {
  /** Unix-epoch milliseconds, as Chrome reports it. */
  time: number;
  type: string;
  text: string;
  /**
   * The document that produced the entry: 1 is the one showing at connect, and each main-frame
   * navigation adds one. 0 is a document that was already replaced when the entry arrived.
   */
  load: number;
  /** Set on history until the time origin has been compared with it (see the file header). */
  unchecked?: boolean;
  /** Set on exceptions, so that Runtime.exceptionRevoked can find the entry. */
  exceptionId?: number;
  frames?: Frame[];
  mapping?: Promise<void>;
};

const framesOf = (stackTrace: any, depth: number): Frame[] | undefined => {
  const frames = (stackTrace?.callFrames ?? []).slice(0, depth).map(
    (f: any): Frame => ({
      functionName: f.functionName || '(anonymous)',
      scriptId: f.scriptId || undefined,
      url: f.url ?? '',
      line0: f.lineNumber ?? 0,
      col0: f.columnNumber ?? 0,
    }),
  );
  return frames.length ? frames : undefined;
};

// Which console.* calls are filed under which level; every other call is a log. How much stack an
// entry keeps: all of it for console.trace(), where the stack is the message; the frame that printed
// it for an error, warning or failed assertion, which is the frame DevTools links to; none for the
// rest, which would otherwise repeat the same stack on every line of a chatty page.
const CONSOLE_LEVEL: Record<string, string> = {
  error: 'error',
  assert: 'error',
  warning: 'warning',
  info: 'info',
  debug: 'debug',
};
const stackDepth = (type: string): number =>
  type === 'trace' ? Infinity : type === 'error' || type === 'warning' || type === 'assert' ? 1 : 0;

const LOG_LEVEL: Record<string, string> = { verbose: 'debug', info: 'info', warning: 'warning', error: 'error' };

export function createConsoleCapture(
  debuggerSession: Pick<DebuggerSession, 'isAttachedTo' | 'describeLocation'>,
): ConsoleCapture {
  const entries: Stored[] = [];
  let loadGeneration = 1;
  let registeredOnClient: CDP.Client | null = null;
  let attaching: Promise<void> = Promise.resolve();
  // The Runtime.evaluate of performance.timeOrigin not answered yet. A read() waits for it rather than send another.
  let checking: Promise<string | undefined> | null = null;
  // Log.enable: whether it has succeeded on the current CDP client, why it failed last, and the one
  // not answered yet, which a read() waits for rather than send another.
  let logLive = false;
  let logFailure: string | undefined;
  let logEnabling: Promise<string | undefined> | null = null;

  // Kept in time order rather than arrival order. Runtime and Log each hand over their history in
  // a burst of their own, so arrival order would put all of one domain's history after the other's.
  const push = (entry: Stored) => {
    let at = entries.length;
    while (at > 0 && entries[at - 1].time > entry.time) at--;
    entries.splice(at, 0, entry);
    if (entries.length > MAX_CONSOLE_LOGS) entries.shift();
    // Mapped now, while the scripts the frames point into are still loaded. Nothing waits for it.
    void mapStack(entry);
  };

  const isCurrent = (entry: Stored) => entry.load === loadGeneration;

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
  const mapStack = (entry: Stored): Promise<void> => {
    if (entry.mapping) return entry.mapping;
    const client = registeredOnClient;
    const todo = (entry.frames ?? []).filter((f) => !f.mapped && f.scriptId);
    if (!client || !todo.length || !isCurrent(entry) || !debuggerSession.isAttachedTo(client)) return Promise.resolve();
    entry.mapping = Promise.all(
      todo.map(async (f) => {
        const at = await debuggerSession.describeLocation(f.scriptId!, f.line0, f.col0).catch(() => null);
        if (at?.source !== undefined) {
          f.mapped = { url: at.source, lineNumber: at.sourceLine!, columnNumber: at.sourceColumn! };
        }
      }),
    ).then(() => {
      entry.mapping = undefined;
    });
    return entry.mapping;
  };

  const attachTo = async (client: CDP.Client): Promise<void> => {
    entries.length = 0;
    loadGeneration = 1;
    checking = null;
    logLive = false;
    logFailure = undefined;
    logEnabling = null;
    let runtimeLive = false;
    // Live output belongs to the document showing now. History is filed under it too, until
    // checkHistory has compared the history with the time origin (see the file header).
    const filed = (live: boolean): Pick<Stored, 'load' | 'unchecked'> =>
      live ? { load: loadGeneration } : { load: loadGeneration, unchecked: true };

    client.Runtime.on('consoleAPICalled', (event: any) => {
      const args: any[] = event.args ?? [];
      const type: string = event.type;
      let text = formatArgs(args);
      for (const arg of args) releaseRemoteObject(client, arg);
      // Closes a console.group(); it prints nothing.
      if (type === 'endGroup') return;
      if (type === 'assert') text = text ? `Assertion failed: ${text}` : 'Assertion failed';
      push({
        time: event.timestamp ?? Date.now(),
        type: CONSOLE_LEVEL[type] ?? 'log',
        text,
        ...filed(runtimeLive),
        frames: framesOf(event.stackTrace, stackDepth(type)),
      });
    });

    client.Runtime.on('exceptionThrown', (event: any) => {
      const d = event.exceptionDetails ?? {};
      const text = exceptionText(d);
      releaseRemoteObject(client, d.exception);
      // A script that fails to compile has no stack, only the position of the error, which stands in for
      // the stack. An exception thrown before the connection has no stack either (see exceptionText), but
      // its text carries the stack lines, function names included, so no frame is made up for it.
      const stackInText = /\n\s+at /.test(d.exception?.description ?? '');
      const frames =
        framesOf(d.stackTrace, Infinity) ??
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
    client.Runtime.on('exceptionRevoked', (event: any) => {
      const at = entries.findIndex((e) => e.exceptionId === event.exceptionId);
      if (at >= 0) entries.splice(at, 1);
    });

    client.Log.on('entryAdded', (event: any) => {
      const e = event.entry ?? {};
      // Some of Chrome's own messages name objects, as "%o" in the text with the objects in `args`
      // ("[DOM] Found 2 elements with non-unique id #email: %o %o").
      const args: any[] = e.args ?? [];
      let text: string = args.length ? formatArgs([{ type: 'string', value: e.text ?? '' }, ...args]) : (e.text ?? '');
      for (const arg of args) releaseRemoteObject(client, arg);
      // The URL is not part of the text of "Failed to load resource: …", and it is what the message is about.
      if (e.url && !text.includes(e.url)) text = `${text} (${e.url})`;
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
    client.Page.on('frameNavigated', (event: any) => {
      if (!event?.frame || event.frame.parentId) return;
      loadGeneration++;
    });

    const log = enableLog(client);
    await client.Runtime.enable();
    runtimeLive = true;
    const logFailed = await log;
    if (logFailed !== undefined) console.error('[chrome-dev-mcp] Log.enable failed, sent again on read:', logFailed);
    // Not awaited: the connection does not wait on it (see the file header).
    void checkHistory(client);
  };

  // Resolves to why Log.enable failed, or to undefined once it has succeeded.
  const enableLog = (client: CDP.Client): Promise<string | undefined> => {
    if (logEnabling) return logEnabling;
    const enabling: Promise<string | undefined> = client.Log.enable()
      .then(
        () => undefined,
        (e: Error) => e.message,
      )
      .then((failure: string | undefined) => {
        if (logEnabling === enabling) logEnabling = null;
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
  const checkHistory = (client: CDP.Client): Promise<string | undefined> => {
    if (checking) return checking;
    const check: Promise<string | undefined> = client.Runtime.evaluate({
      expression: 'performance.timeOrigin',
      returnByValue: true,
      ...OWN_EXPRESSION,
    })
      .then(
        (answer: any) => {
          const origin = answer?.result?.value;
          if (typeof origin === 'number') return origin;
          return answer?.exceptionDetails?.exception?.description ?? 'performance.timeOrigin is not a number';
        },
        (e: Error) => e.message,
      )
      .then((origin: number | string) => {
        if (checking === check) checking = null;
        if (typeof origin === 'string') return origin;
        if (registeredOnClient !== client) return undefined;
        for (const e of entries) {
          if (!e.unchecked) continue;
          e.unchecked = undefined;
          if (e.time < origin) e.load = 0;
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
      let logDomainMissing: string | undefined;
      if (registeredOnClient && logFailure !== undefined) {
        const failed = await withTimeout(enableLog(registeredOnClient), PAGE_COMMAND_TIMEOUT_MS);
        if (failed === TIMED_OUT) logDomainMissing = `Log.enable did not answer within ${PAGE_COMMAND_TIMEOUT_MS}ms`;
        else if (failed !== undefined) logDomainMissing = `Log.enable failed (${failed})`;
      }
      if (registeredOnClient && entries.some((e) => e.unchecked && isCurrent(e))) {
        const failed = await withTimeout(checkHistory(registeredOnClient), PAGE_COMMAND_TIMEOUT_MS);
        if (failed === TIMED_OUT) return { historyUnchecked: TIMED_OUT };
        if (failed !== undefined) return { historyUnchecked: failed };
      }
      // Filtering before the slice is the point of `since`: `limit` would otherwise be spent on a
      // replaced page. Which document is current is taken now, so a navigation during the wait
      // below cannot relabel what was selected.
      const selected = entries
        .filter((e) => (since === 'current-page-load' ? isCurrent(e) : true) && (level ? e.type === level : true))
        .slice(-limit)
        .map((e) => ({ e, current: isCurrent(e) }));

      const mapping = await withTimeout(
        Promise.all(selected.map(({ e }) => mapStack(e))),
        CONSOLE_STACK_MAP_TIMEOUT_MS,
      );

      // Only what is NOT from the page as it stands now gets marked, so an unmarked entry is current.
      const logs = selected.map(({ e, current }) => ({
        timestamp: new Date(e.time).toISOString(),
        type: e.type,
        text: e.text,
        ...(!current && { from: 'earlier-page-load' as const }),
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
