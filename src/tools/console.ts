import CDP from 'chrome-remote-interface';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  CONSOLE_STACK_MAP_TIMEOUT_MS,
  MAX_CONSOLE_LOGS,
  NOT_CONNECTED,
  PAGE_COMMAND_TIMEOUT_MS,
  rendererTimedOut,
} from '../constants.js';
import type { ConsoleCapture } from '../console-capture.js';
import { currentDialog, dialogHold } from '../dialog.js';
import type { DebuggerSession } from '../debugger-session.js';
import { TIMED_OUT } from '../timeout.js';

export function registerConsoleTools(
  server: McpServer,
  getClient: () => Promise<CDP.Client | null>,
  debuggerSession: DebuggerSession,
  capture: ConsoleCapture,
): void {
  server.registerTool(
    'get_console_logs',
    {
      description:
        "Return browser console messages, uncaught exceptions and Chrome's own messages such as failed resource loads, " +
        'including the history already visible in DevTools before this server connected. ' +
        '`stackTrace` (source-mapped when available) is the full stack for exceptions and console.trace(); ' +
        'for console.error/warn/assert it is only the frame that printed the message. ' +
        'Reloading or navigating the page does NOT clear this buffer: output from the old document stays and the new one is appended to it, ' +
        'so an entry carries `from` when it predates the document showing now.',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_CONSOLE_LOGS)
          .default(100)
          .describe('Maximum number of most-recent entries to return'),
        level: z
          .enum(['log', 'info', 'debug', 'warning', 'error', 'exception'])
          .optional()
          .describe('Filter by log level / type. Omit to return all levels.'),
        since: z
          .enum(['earlier-page-load', 'current-page-load'])
          .default('earlier-page-load')
          .describe(
            '`current-page-load` is only the document showing now, what it printed before this server connected ' +
              'included. It answers "did my change introduce a new error": reload, ask for it, and an empty result ' +
              'is a real answer. `earlier-page-load` (the default) adds the documents this tab showed before it.',
          ),
      }),
      outputSchema: z.object({
        logs: z
          .array(
            z.object({
              timestamp: z.string(),
              type: z.string(),
              text: z.string(),
              from: z.literal('earlier-page-load').optional(),
              stackTrace: z
                .array(
                  z.object({
                    functionName: z.string(),
                    url: z.string(),
                    lineNumber: z.number(),
                    columnNumber: z.number(),
                  }),
                )
                .optional(),
            }),
          )
          .describe('Oldest first.'),
      }),
      annotations: {
        title: 'Get console logs',
        readOnlyHint: true,
      },
    },
    async ({ limit, level, since }) => {
      const client = await getClient();
      if (!client) return NOT_CONNECTED;
      // Collecting the entries does not need the debugger session. The attach is for the source
      // maps: the debugger session's resolver knows a script only once Chrome has reported it to an
      // attached debugger. So a debugger that cannot attach costs the mapping only, and the
      // entries are returned anyway.
      // A dialog holds Debugger.enable back until it is closed, so the attach is not even tried
      // then: the caller would wait PAGE_COMMAND_TIMEOUT_MS for a note saying the stack traces
      // are not mapped.
      let unmapped: string | undefined;
      const dialog = currentDialog();
      if (dialog) {
        if (!debuggerSession.hasAttached(client)) {
          unmapped =
            `the debugger cannot attach while the page is ${dialogHold(dialog).causes}. ` +
            'Call again once the dialog is closed to get them mapped.';
        }
      } else {
        const attached = await debuggerSession.attach(client).catch((e: Error) => e);
        if (attached instanceof Error) {
          unmapped = `the debugger could not attach (${attached.message}). Call again to retry.`;
        } else if (!attached) {
          unmapped =
            `the debugger did not attach within ${PAGE_COMMAND_TIMEOUT_MS}ms. ` +
            'Call again once the page responds to get them mapped.';
        }
      }

      const read = await capture.read({ limit, level, since });
      // History not compared with the page's time origin could come from an earlier page load, and
      // be returned as current (see console-capture.ts).
      if ('historyUnchecked' in read) {
        if (read.historyUnchecked === TIMED_OUT) {
          return rendererTimedOut('get_console_logs (reading when the page loaded)');
        }
        return {
          content: [
            {
              type: 'text' as const,
              text:
                'Error: get_console_logs could not tell which page load printed the entries from before this ' +
                `server connected: reading when the page loaded failed (${read.historyUnchecked}). Call again to retry.`,
            },
          ],
          isError: true,
        };
      }
      const { logs, stillMapping, logDomainMissing } = read;
      // Given with an empty result too: the missing messages could be all there is.
      const missing =
        logDomainMissing &&
        `Chrome's own messages, such as failed resource loads, are missing: ${logDomainMissing}. ` +
          'Call again to retry; Chrome hands over the ones it has collected once Log.enable succeeds.';
      const note = !logs.some((l) => l.stackTrace)
        ? undefined
        : unmapped
          ? `Stack traces are at their positions in the loaded scripts, not source-mapped: ${unmapped}`
          : stillMapping
            ? `Some stack frames are at their positions in the loaded scripts: they were still being source-mapped ` +
              `after ${CONSOLE_STACK_MAP_TIMEOUT_MS}ms. Call again to get them mapped.`
            : undefined;

      // An empty result reads very differently depending on what was asked for: with
      // `current-page-load` it is the useful answer "this page has printed nothing", which
      // "nothing captured yet" would misreport as the buffer being empty.
      const empty =
        since === 'current-page-load'
          ? 'No console entries from the page currently loaded.'
          : 'No console entries captured yet.';

      return {
        content: [
          { type: 'text' as const, text: logs.length === 0 ? empty : JSON.stringify(logs, null, 2) },
          ...(note ? [{ type: 'text' as const, text: note }] : []),
          ...(missing ? [{ type: 'text' as const, text: missing }] : []),
        ],
        structuredContent: { logs },
      };
    },
  );
}
