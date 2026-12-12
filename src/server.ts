import CDP from 'chrome-remote-interface';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import pkgInfo from '../package.json' with { type: 'json' };
import { createConsoleCapture } from './console-capture.js';
import { createDebuggerSession } from './debugger-session.js';
import { createNetworkCapture } from './network-capture.js';
import { registerCaptureTools } from './tools/capture.js';
import { registerConsoleTools } from './tools/console.js';
import { registerDebuggerTools } from './tools/debugger.js';
import { registerNavigationTools } from './tools/navigation.js';
import { registerNetworkTools } from './tools/network.js';
import { registerPageTools } from './tools/page.js';
import { registerTabTools } from './tools/tabs.js';
import type { SwitchResult } from './targets.js';

// Assembly only. Three objects own all the mutable state; each tool group is handed just the
// dependencies it actually uses, rather than one shared context object.
//
// They attach on deliberately different schedules. Network and console capture are eager:
// enableTarget in targets.ts attaches both at connect time, because Network.enable hands over no
// history at all, and Runtime.enable hands over its history only once per connection. The
// Debugger session is lazy, because Debugger.enable has a real cost.
export function createServer(
  getClient: () => Promise<CDP.Client | null>,
  switchToTarget: (targetId: string) => Promise<SwitchResult>,
  getCurrentTargetId: () => string | null,
) {
  const debuggerSession = createDebuggerSession();
  const networkCapture = createNetworkCapture();
  const consoleCapture = createConsoleCapture(debuggerSession);

  const server = new McpServer({
    name: pkgInfo.name,
    version: pkgInfo.version,
  });

  registerTabTools(server, { switchToTarget, getCurrentTargetId, debuggerSession });
  registerPageTools(server, getClient, debuggerSession);
  registerNavigationTools(server, getClient, debuggerSession);
  registerDebuggerTools(server, getClient, debuggerSession);
  registerConsoleTools(server, getClient, debuggerSession, consoleCapture);
  registerNetworkTools(server, getClient, networkCapture);
  registerCaptureTools(server, consoleCapture, networkCapture);

  return { server, attachNetwork: networkCapture.attach, attachConsole: consoleCapture.attach };
}
