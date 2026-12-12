import { describe, it, expect, vi } from 'vitest';
import { CONSOLE_STACK_MAP_TIMEOUT_MS, PAGE_COMMAND_TIMEOUT_MS } from '../constants.js';
import { watchDialogs } from '../dialog.js';
import { fireCdp, inlineSourceMap, makeMockClient, setupServer } from '../test-helpers.js';

const T0 = Date.UTC(2026, 10, 26, 3, 0, 0);
let clock = T0;

const str = (value: string) => ({ type: 'string', value });

// What Chrome sends for a console.* call. `timestamp` is Unix-epoch milliseconds, as in CDP.
const call = (cdp: any, type: string, args: any[], extra: Record<string, unknown> = {}) =>
  fireCdp(cdp, 'Runtime', 'consoleAPICalled', { type, args, timestamp: (clock += 10), ...extra });
const say = (cdp: any, text: string, type = 'log') => call(cdp, type, [str(text)]);

const throwError = (cdp: any, details: Record<string, unknown>, timestamp = (clock += 10)) =>
  fireCdp(cdp, 'Runtime', 'exceptionThrown', { timestamp, exceptionDetails: { text: 'Uncaught', ...details } });

const navigate = (cdp: any, url = 'http://localhost/2', parentId?: string) =>
  fireCdp(cdp, 'Page', 'frameNavigated', { frame: { url, loaderId: url, ...(parentId ? { parentId } : {}) } });

const frame = (functionName: string, lineNumber = 0, scriptId = 's1') => ({
  functionName,
  scriptId,
  url: 'http://localhost/app.js',
  lineNumber,
  columnNumber: 0,
});

const read = async (client: any, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name: 'get_console_logs', arguments: args })) as any;
const logsOf = async (client: any, args: Record<string, unknown> = {}) =>
  (await read(client, args)).structuredContent.logs;
const texts = async (client: any, args: Record<string, unknown> = {}) =>
  (await logsOf(client, args)).map((l: any) => l.text);
const marks = async (client: any, args: Record<string, unknown> = {}) =>
  (await logsOf(client, args)).map((l: any) => `${l.text}:${l.from ?? 'current'}`);

// Connected and capturing, as enableTarget leaves a connection.
const connected = async (cdp: any = makeMockClient()) => {
  const { mcpClient, attachConsole } = await setupServer(cdp);
  await attachConsole(cdp);
  return { cdp, client: mcpClient };
};

// Chrome hands over the history it holds before it answers Runtime.enable and Log.enable. Holding
// both open is how that window is reproduced here. `timeOrigin` is what the page answers when the
// capture reads performance.timeOrigin afterwards; by default an hour before T0.
const withHeldEnables = async (timeOrigin = T0 - 3_600_000) => {
  let releaseRuntime: () => void = () => {};
  let releaseLog: () => void = () => {};
  const enable = vi.fn(() => new Promise<void>((resolve) => (releaseRuntime = () => resolve())));
  const evaluate = vi.fn().mockResolvedValue({ result: { value: timeOrigin } });
  const cdp: any = makeMockClient(evaluate, undefined, {}, {}, { enable });
  cdp.Log.enable = vi.fn(() => new Promise<void>((resolve) => (releaseLog = () => resolve())));
  const { mcpClient, attachConsole } = await setupServer(cdp);
  const attached = attachConsole(cdp);
  return {
    cdp,
    client: mcpClient,
    evaluate,
    release: async () => {
      releaseRuntime();
      releaseLog();
      await attached;
    },
  };
};

describe('get_console_logs', () => {
  it('files console calls under their level', async () => {
    const { cdp, client } = await connected();

    say(cdp, 'hello');
    say(cdp, 'careful', 'warning');
    say(cdp, 'boom', 'error');
    call(cdp, 'assert', [str('x > 0')]);
    say(cdp, 'tabular', 'table');

    const logs = await logsOf(client);
    expect(logs.map((l: any) => `${l.type}:${l.text}`)).toEqual([
      'log:hello',
      'warning:careful',
      'error:boom',
      'error:Assertion failed: x > 0',
      'log:tabular',
    ]);
    expect(await texts(client, { level: 'error' })).toEqual(['boom', 'Assertion failed: x > 0']);
  });

  it('prints a Date or a RegExp as its description alone', async () => {
    const { cdp, client } = await connected();
    const withPreview = (subtype: string, description: string) => ({
      type: 'object',
      subtype,
      description,
      preview: { type: 'object', subtype, description, overflow: false, properties: [] },
    });

    call(cdp, 'log', [withPreview('date', 'Tue Dec 02 2026 19:00:00 GMT+0800'), withPreview('regexp', '/a/g')]);

    expect(await texts(client)).toEqual(['Tue Dec 02 2026 19:00:00 GMT+0800 /a/g']);
  });

  it('formats the arguments the way DevTools prints them, and releases the objects among them', async () => {
    const { cdp, client } = await connected();

    call(cdp, 'log', [
      str('%c%s has %d items'),
      str('color: red'),
      str('cart'),
      { type: 'number', value: 3.7 },
      {
        type: 'object',
        objectId: 'obj-1',
        preview: {
          type: 'object',
          description: 'Object',
          overflow: false,
          properties: [
            { name: 'id', type: 'number', value: '7' },
            { name: 'name', type: 'string', value: 'Ann' },
          ],
        },
      },
      {
        type: 'object',
        subtype: 'array',
        objectId: 'obj-2',
        preview: {
          type: 'object',
          subtype: 'array',
          description: 'Array(3)',
          overflow: true,
          properties: [{ name: '0', type: 'number', value: '1' }],
        },
      },
      { type: 'undefined' },
      { type: 'number', unserializableValue: 'NaN' },
    ]);

    expect(await texts(client)).toEqual(['cart has 3 items Object {id: 7, name: "Ann"} Array(3) [1, …] undefined NaN']);
    expect(cdp.Runtime.releaseObject).toHaveBeenCalledWith({ objectId: 'obj-1' });
    expect(cdp.Runtime.releaseObject).toHaveBeenCalledWith({ objectId: 'obj-2' });
  });

  it('records an uncaught exception with its message and full stack, and releases the exception', async () => {
    const { cdp, client } = await connected();

    throwError(cdp, {
      exceptionId: 1,
      exception: {
        type: 'object',
        subtype: 'error',
        objectId: 'err-1',
        description: 'Error: boom\n    at f (app.js:1:1)',
      },
      stackTrace: { callFrames: [frame('f'), frame('', 4)] },
    });

    const [entry] = await logsOf(client);
    expect(entry.type).toBe('exception');
    expect(entry.text).toBe('Uncaught Error: boom');
    expect(entry.stackTrace).toEqual([
      { functionName: 'f', url: 'http://localhost/app.js', lineNumber: 1, columnNumber: 1 },
      { functionName: '(anonymous)', url: 'http://localhost/app.js', lineNumber: 5, columnNumber: 1 },
    ]);
    expect(cdp.Runtime.releaseObject).toHaveBeenCalledWith({ objectId: 'err-1' });
  });

  // Chrome hands over an exception thrown before the connection without a stack.
  it('keeps the stack lines of the message when the exception comes without a stack', async () => {
    const { cdp, client } = await connected();

    throwError(cdp, {
      exception: { type: 'object', subtype: 'error', description: 'Error: early\n    at boot (app.js:3:9)' },
    });

    const [entry] = await logsOf(client);
    expect(entry.text).toBe('Uncaught Error: early\n    at boot (app.js:3:9)');
    expect(entry).not.toHaveProperty('stackTrace');
  });

  // A script that fails to compile reports the whole line in `text`, and its position instead of a stack.
  it('records a syntax error once, at its position', async () => {
    const { cdp, client } = await connected();

    throwError(cdp, {
      text: "Uncaught SyntaxError: Unexpected token ';'",
      exception: { type: 'object', subtype: 'error', description: "SyntaxError: Unexpected token ';'" },
      scriptId: 's1',
      url: 'http://localhost/broken.js',
      lineNumber: 2,
      columnNumber: 8,
    });

    const [entry] = await logsOf(client);
    expect(entry.text).toBe("Uncaught SyntaxError: Unexpected token ';'");
    expect(entry.stackTrace).toEqual([
      { functionName: '(anonymous)', url: 'http://localhost/broken.js', lineNumber: 3, columnNumber: 9 },
    ]);
  });

  // Chrome hands over an exception thrown before the connection without a stack, but with its position.
  it('makes up no frame for an exception whose text carries its stack', async () => {
    const { cdp, client } = await connected();

    throwError(cdp, {
      exception: {
        type: 'object',
        subtype: 'error',
        description: 'Error: x\n    at boom (http://localhost/app.js:1:22)',
      },
      scriptId: 's1',
      url: 'http://localhost/app.js',
      lineNumber: 0,
      columnNumber: 21,
    });

    const [entry] = await logsOf(client);
    expect(entry.text).toBe('Uncaught Error: x\n    at boom (http://localhost/app.js:1:22)');
    expect(entry).not.toHaveProperty('stackTrace');
  });

  it('drops a rejection that the page handles after it was reported', async () => {
    const { cdp, client } = await connected();

    throwError(cdp, { text: 'Uncaught (in promise)', exceptionId: 7, exception: { type: 'string', value: 'late' } });
    throwError(cdp, { text: 'Uncaught (in promise)', exceptionId: 8, exception: { type: 'string', value: 'never' } });
    fireCdp(cdp, 'Runtime', 'exceptionRevoked', { reason: 'Handler added to rejected promise', exceptionId: 7 });

    expect(await texts(client)).toEqual(['Uncaught (in promise) never']);
  });

  // Chrome's own DOM messages name the elements as "%o", with the nodes in `args`.
  it("substitutes the objects Chrome's own messages name, and releases them", async () => {
    const { cdp, client } = await connected();
    const node = (objectId: string, description: string) => ({
      type: 'object',
      subtype: 'node',
      objectId,
      description,
    });

    fireCdp(cdp, 'Log', 'entryAdded', {
      entry: {
        source: 'rendering',
        level: 'verbose',
        text: '[DOM] Found 2 elements with non-unique id #email: %o %o',
        args: [node('n1', 'input#email'), node('n2', 'input#email.alt')],
        timestamp: T0,
      },
    });

    const [entry] = await logsOf(client);
    expect(entry.type).toBe('debug');
    expect(entry.text).toBe('[DOM] Found 2 elements with non-unique id #email: input#email input#email.alt');
    expect(cdp.Runtime.releaseObject).toHaveBeenCalledWith({ objectId: 'n1' });
    expect(cdp.Runtime.releaseObject).toHaveBeenCalledWith({ objectId: 'n2' });
  });

  it("includes Chrome's own messages, with the URL they are about", async () => {
    const { cdp, client } = await connected();

    fireCdp(cdp, 'Log', 'entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
        url: 'http://localhost/missing.png',
        timestamp: T0,
      },
    });

    const [entry] = await logsOf(client);
    expect(entry).toEqual({
      timestamp: new Date(T0).toISOString(),
      type: 'error',
      text: 'Failed to load resource: the server responded with a status of 404 (Not Found) (http://localhost/missing.png)',
    });
  });

  it('keeps a stack only where it is the point of the message', async () => {
    const { cdp, client } = await connected();
    const stackTrace = { callFrames: [frame('inner'), frame('outer', 1)] };

    call(cdp, 'log', [str('plain')], { stackTrace });
    call(cdp, 'error', [str('failed')], { stackTrace });
    call(cdp, 'trace', [str('how did we get here')], { stackTrace });

    const logs = await logsOf(client);
    expect(logs[0]).not.toHaveProperty('stackTrace');
    expect(logs[1].stackTrace.map((f: any) => f.functionName)).toEqual(['inner']);
    expect(logs[2].stackTrace.map((f: any) => f.functionName)).toEqual(['inner', 'outer']);
  });

  // The history keeps the time Chrome stamped on it: when the page printed it, not when it was handed over.
  it('files the history handed over at connect under the page showing then, with its own time', async () => {
    const { cdp, client, release } = await withHeldEnables();
    fireCdp(cdp, 'Runtime', 'executionContextCreated', { context: { id: 1 } });
    call(cdp, 'log', [str('was-already-in-devtools')], { timestamp: T0 - 60_000, executionContextId: 1 });
    await release();
    say(cdp, 'captured-live');

    const logs = await logsOf(client, { since: 'current-page-load' });
    expect(logs.map((l: any) => `${l.text}:${l.from ?? 'current'}`)).toEqual([
      'was-already-in-devtools:current',
      'captured-live:current',
    ]);
    expect(logs[0].timestamp).toBe(new Date(T0 - 60_000).toISOString());

    navigate(cdp);
    expect(await marks(client)).toEqual([
      'was-already-in-devtools:earlier-page-load',
      'captured-live:earlier-page-load',
    ]);
  });

  // Chrome hands over only the current document's history, as measured, but nothing documents it.
  // An iframe that reloaded is part of the current document, though its old context is gone too.
  it("files Runtime history older than the document's time origin under an earlier document", async () => {
    const { cdp, client, release } = await withHeldEnables(T0);
    call(cdp, 'log', [str('from-a-replaced-document')], { timestamp: T0 - 500, executionContextId: 0 });
    call(cdp, 'log', [str('from-a-reloaded-iframe')], { timestamp: T0 + 300, executionContextId: 0 });
    call(cdp, 'log', [str('from-this-document')], { timestamp: T0 + 400, executionContextId: 1 });
    await release();

    await vi.waitFor(async () =>
      expect(await marks(client)).toEqual([
        'from-a-replaced-document:earlier-page-load',
        'from-a-reloaded-iframe:current',
        'from-this-document:current',
      ]),
    );
  });

  it("files Log history older than the document's time origin under an earlier document", async () => {
    const { cdp, client, evaluate, release } = await withHeldEnables(T0);
    const entry = (text: string, timestamp: number) =>
      fireCdp(cdp, 'Log', 'entryAdded', { entry: { level: 'error', text, timestamp } });
    entry('before-this-document', T0 - 500);
    entry('from-this-document', T0 + 5);
    await release();

    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledWith(expect.objectContaining({ disableBreaks: true })));
    await vi.waitFor(async () =>
      expect(await marks(client)).toEqual(['before-this-document:earlier-page-load', 'from-this-document:current']),
    );
  });

  // The time origin is answered after the enables. A read sent in between waits for it.
  it('waits for the time origin before it selects the history', async () => {
    const { cdp, client, evaluate, release } = await withHeldEnables();
    let answer: (value: unknown) => void = () => {};
    evaluate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await read(client); // attaches the debugger session, so that the read below waits on the check alone
    call(cdp, 'log', [str('from-a-replaced-document')], { timestamp: T0 - 500 });
    await release();

    const pending = texts(client, { since: 'current-page-load' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer({ result: { value: T0 } });

    expect(await pending).toEqual([]);
  });

  // Without the time origin, history from an earlier page load could be returned as current.
  it('fails rather than guess when the page does not answer the time origin in time', async () => {
    const { cdp, client, evaluate, release } = await withHeldEnables();
    let answer: (value: unknown) => void = () => {};
    evaluate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await read(client); // attaches the debugger session, so that the read below waits on the check alone
    call(cdp, 'log', [str('from-a-replaced-document')], { timestamp: T0 - 500 });
    await release();

    vi.useFakeTimers();
    let during: any;
    try {
      const pending = read(client);
      await vi.advanceTimersByTimeAsync(PAGE_COMMAND_TIMEOUT_MS + 1);
      during = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(during.isError).toBe(true);
    expect(during.content[0].text).toContain(
      `get_console_logs (reading when the page loaded) did not answer within ${PAGE_COMMAND_TIMEOUT_MS}ms`,
    );

    answer({ result: { value: T0 } });
    expect(await marks(client)).toEqual(['from-a-replaced-document:earlier-page-load']);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('reads the time origin again when an earlier read of it failed', async () => {
    const { cdp, client, evaluate, release } = await withHeldEnables(T0);
    evaluate
      .mockRejectedValueOnce(new Error('Execution context was destroyed.'))
      .mockRejectedValueOnce(new Error('Execution context was destroyed.'));
    call(cdp, 'log', [str('from-a-replaced-document')], { timestamp: T0 - 500 });
    await release();

    const failed = await read(client);
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain('(Execution context was destroyed.). Call again to retry.');

    expect(await marks(client)).toEqual(['from-a-replaced-document:earlier-page-load']);
    expect(evaluate).toHaveBeenCalledTimes(3);
  });

  // Once the page has navigated, the history is from an earlier page load whatever the time origin says.
  it('neither waits for the time origin nor fails without it after a navigation', async () => {
    const { cdp, client, evaluate, release } = await withHeldEnables();
    evaluate.mockReturnValueOnce(new Promise(() => {}));
    call(cdp, 'log', [str('from-the-document-at-connect')], { timestamp: T0 - 500 });
    await release();
    navigate(cdp);

    expect(await marks(client)).toEqual(['from-the-document-at-connect:earlier-page-load']);
  });

  // A failed Log.enable costs Chrome's own messages only, and only until Log.enable succeeds.
  describe('when Log.enable fails', () => {
    const entry = (cdp: any, text: string, timestamp: number) =>
      fireCdp(cdp, 'Log', 'entryAdded', { entry: { level: 'error', text, timestamp } });

    // Log.enable fails at connect, then the next `failures` times it is sent. Once it succeeds, it
    // hands over `collected` before it answers, as Chrome does.
    const connectedWithoutLog = async (failures: number, collected: Array<[string, number]> = []) => {
      const evaluate = vi.fn().mockResolvedValue({ result: { value: T0 } });
      const cdp: any = makeMockClient(evaluate);
      let failed = 0;
      cdp.Log.enable = vi.fn(async () => {
        if (failed++ <= failures) throw new Error('Log.enable wasn’t found');
        for (const [text, timestamp] of collected) entry(cdp, text, timestamp);
      });
      const { mcpClient, attachConsole } = await setupServer(cdp);
      await attachConsole(cdp);
      return { cdp, client: mcpClient };
    };

    it('still connects, and says which messages are missing', async () => {
      const { cdp, client } = await connectedWithoutLog(1);
      say(cdp, 'hello');

      const result = await read(client);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.logs.map((l: any) => l.text)).toEqual(['hello']);
      expect(result.content.at(-1).text).toBe(
        "Chrome's own messages, such as failed resource loads, are missing: Log.enable failed (Log.enable wasn’t found). " +
          'Call again to retry; Chrome hands over the ones it has collected once Log.enable succeeds.',
      );
    });

    it('says so with an empty result too', async () => {
      const { client } = await connectedWithoutLog(1);

      const result = await read(client);
      expect(result.content.map((c: any) => c.text.split(':')[0])).toEqual([
        'No console entries captured yet.',
        "Chrome's own messages, such as failed resource loads, are missing",
      ]);
    });

    it('sends Log.enable again on the next call, and returns what Chrome collected meanwhile', async () => {
      const { cdp, client } = await connectedWithoutLog(0, [
        ['from-a-replaced-document', T0 - 500],
        ['collected-meanwhile', T0 + 5],
      ]);

      const result = await read(client);
      expect(result.content).toHaveLength(1);
      expect(await marks(client)).toEqual([
        'from-a-replaced-document:earlier-page-load',
        'collected-meanwhile:current',
      ]);
      expect(cdp.Log.enable).toHaveBeenCalledTimes(2);
    });

    // What Log.enable hands over after a navigation is the history of the page showing then.
    it('files what a later Log.enable hands over under the page showing then', async () => {
      const { cdp, client } = await connectedWithoutLog(0, [
        ['before-the-navigation', T0 - 500],
        ['after-the-navigation', T0 + 5],
      ]);
      navigate(cdp);

      expect(await marks(client, { since: 'current-page-load' })).toEqual(['after-the-navigation:current']);
    });
  });

  // Runtime and Log each hand their history over in a burst of their own.
  it("puts Log's history and Runtime's in time order, not arrival order", async () => {
    const { cdp, client } = await connected();

    call(cdp, 'log', [str('second')], { timestamp: T0 + 2 });
    fireCdp(cdp, 'Log', 'entryAdded', { entry: { level: 'error', text: 'first', timestamp: T0 + 1 } });

    expect(await texts(client)).toEqual(['first', 'second']);
  });

  it('listens before it sends Runtime.enable', async () => {
    const cdp: any = makeMockClient();
    const order: string[] = [];
    cdp.Runtime.on.mockImplementation((event: string) => order.push(`on:${event}`));
    cdp.Runtime.enable.mockImplementation(() => order.push('Runtime.enable'));
    const { attachConsole } = await setupServer(cdp);

    await attachConsole(cdp);

    expect(order.indexOf('Runtime.enable')).toBeGreaterThan(order.indexOf('on:consoleAPICalled'));
    expect(order.indexOf('Runtime.enable')).toBeGreaterThan(order.indexOf('on:exceptionThrown'));
  });

  // The whole point of the stamp: a reload leaves the old output in place, so without a marker the
  // only way to tell the pages apart is to compare times against a navigation the caller cannot see.
  it('marks entries from before a navigation and leaves the current ones unmarked', async () => {
    const { cdp, client } = await connected();

    say(cdp, 'from-first-page');
    navigate(cdp);
    say(cdp, 'from-second-page');

    expect(await marks(client)).toEqual(['from-first-page:earlier-page-load', 'from-second-page:current']);
  });

  it('returns only the current document for since: current-page-load', async () => {
    const { cdp, client, release } = await withHeldEnables();
    say(cdp, 'backlog');
    await release();
    say(cdp, 'first-page');

    expect(await texts(client, { since: 'current-page-load' })).toEqual(['backlog', 'first-page']);

    navigate(cdp);
    say(cdp, 'second-page');

    expect(await texts(client, { since: 'current-page-load' })).toEqual(['second-page']);
    expect(await texts(client)).toEqual(['backlog', 'first-page', 'second-page']);
  });

  it('composes since with the level filter', async () => {
    const { cdp, client } = await connected();

    say(cdp, 'old-error', 'error');
    navigate(cdp);
    say(cdp, 'new-error', 'error');
    say(cdp, 'new-log');

    expect(await texts(client, { since: 'current-page-load', level: 'error' })).toEqual(['new-error']);
  });

  // An iframe swapping out does not make the page's own output stale.
  it('ignores subframe navigations', async () => {
    const { cdp, client } = await connected();

    say(cdp, 'still-this-page');
    navigate(cdp, 'http://localhost/iframe', 'parent-frame-id');

    expect(await marks(client)).toEqual(['still-this-page:current']);
  });

  // "Nothing captured yet" and "this page has printed nothing" are different answers, and the
  // second one is the useful result of a check after a reload.
  it('says which emptiness it means', async () => {
    const { cdp, client } = await connected();

    say(cdp, 'from-first-page');
    navigate(cdp);

    expect((await read(client, { since: 'current-page-load' })).content[0].text).toContain('currently loaded');
    expect((await read(client)).content[0].text).not.toContain('No console entries');
  });
});

describe('get_console_logs stack traces', () => {
  const scriptWithMap = (sourceMapURL: string) => ({ scriptId: 's1', url: 'http://localhost/app.js', sourceMapURL });
  // Line 1, column 0 of app.js is line 10, column 4 of src/App.tsx.
  const appMap = inlineSourceMap(['src/App.tsx'], [[[0, 0, 10, 4]]]);
  const mapped = { functionName: 'f', url: 'http://localhost/src/App.tsx', lineNumber: 10, columnNumber: 5 };

  // An exception thrown before the first debugger tool call points into a script the debugger session has
  // not been told about yet. Its frame is mapped once the debugger session knows the script.
  it('maps a frame on a later read once the script it points into is known', async () => {
    const { cdp, client } = await connected();
    throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });

    const before = await logsOf(client);
    expect(before[0].stackTrace).toEqual([
      { functionName: 'f', url: 'http://localhost/app.js', lineNumber: 1, columnNumber: 1 },
    ]);

    fireCdp(cdp, 'Debugger', 'scriptParsed', scriptWithMap(appMap));
    expect((await logsOf(client))[0].stackTrace).toEqual([mapped]);
  });

  it('keeps arrival order, and answers with unmapped frames when the map does not arrive in time', async () => {
    let answer: (body: string) => void = () => {};
    const fetching = new Promise<string>((resolve) => (answer = resolve));
    vi.stubGlobal('fetch', () => fetching.then((body) => ({ ok: true, text: async () => body })));
    try {
      const { cdp, client } = await connected();
      await read(client); // attaches the debugger session, which registers scriptParsed
      fireCdp(cdp, 'Debugger', 'scriptParsed', scriptWithMap('app.js.map'));

      throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });
      say(cdp, 'retrying');

      vi.useFakeTimers();
      let during: any;
      try {
        const pending = logsOf(client);
        await vi.advanceTimersByTimeAsync(CONSOLE_STACK_MAP_TIMEOUT_MS + 1);
        during = await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(during.map((l: any) => l.text)).toEqual(['Uncaught', 'retrying']);
      expect(during[0].stackTrace[0].url).toBe('http://localhost/app.js');

      answer(JSON.stringify({ version: 3, sources: ['src/App.tsx'], names: [], mappings: 'AASI' }));
      expect((await logsOf(client))[0].stackTrace).toEqual([mapped]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // A scriptId names a script only within one renderer, so another tab's scripts can have the same ids.
  it("does not map a frame through another tab's scripts", async () => {
    const a: any = makeMockClient();
    const b: any = makeMockClient();
    let current = a;
    const { mcpClient: client, attachConsole } = await setupServer(() => current);
    await attachConsole(a);
    await read(client); // the debugger attaches to tab a
    fireCdp(a, 'Debugger', 'scriptParsed', scriptWithMap(appMap));

    current = b;
    await attachConsole(b);
    throwError(b, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });

    expect((await logsOf(client))[0].stackTrace).toEqual([
      { functionName: 'f', url: 'http://localhost/app.js', lineNumber: 1, columnNumber: 1 },
    ]);
  });

  // After a cross-site navigation the new renderer's scriptIds can repeat the old ones.
  it('does not map a frame of an earlier document through the current one', async () => {
    const { cdp, client } = await connected();
    throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });
    navigate(cdp);

    await read(client); // the debugger attaches, after the navigation
    fireCdp(cdp, 'Debugger', 'scriptParsed', scriptWithMap(appMap));

    const [entry] = await logsOf(client);
    expect(entry.from).toBe('earlier-page-load');
    expect(entry.stackTrace[0].url).toBe('http://localhost/app.js');
  });

  // Mapping is what the debugger is for here; the entries are already captured without it.
  it('returns the entries, unmapped and with a note, when the debugger does not attach', async () => {
    const { cdp, client } = await connected(
      makeMockClient(undefined, undefined, { enable: vi.fn(() => new Promise(() => {})) }),
    );
    throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });

    vi.useFakeTimers();
    try {
      const pending = read(client);
      await vi.advanceTimersByTimeAsync(PAGE_COMMAND_TIMEOUT_MS + 1);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.logs[0].stackTrace[0].url).toBe('http://localhost/app.js');
      expect(result.content[1].text).toContain('not source-mapped');
      expect(result.content[1].text).toContain(`did not attach within ${PAGE_COMMAND_TIMEOUT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when a dialog holds back a debugger attach already under way', async () => {
    const cdp: any = makeMockClient(undefined, undefined, { enable: vi.fn(() => new Promise(() => {})) });
    let opening: (event: any) => void = () => {};
    let closed: () => void = () => {};
    cdp.Page.javascriptDialogOpening = (listener: any) => (opening = listener);
    cdp.Page.javascriptDialogClosed = (listener: any) => (closed = listener);
    watchDialogs(cdp);
    try {
      const { client } = await connected(cdp);
      throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });
      // Starts the attach, which Debugger.enable never lets finish.
      void client.callTool({ name: 'get_debugger_state', arguments: {} }).catch(() => {});
      await vi.waitFor(() => expect(cdp.Debugger.enable).toHaveBeenCalled());
      opening({ type: 'alert', message: 'hi' });

      const result = await read(client);
      expect(result.structuredContent.logs).toHaveLength(1);
      expect(result.content[1].text).toContain('not source-mapped');
      expect(result.content[1].text).toContain('alert dialog');
    } finally {
      closed();
    }
  });

  it('says so when frames were still being mapped at the deadline', async () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    try {
      const { cdp, client } = await connected();
      await read(client);
      fireCdp(cdp, 'Debugger', 'scriptParsed', scriptWithMap('app.js.map'));
      throwError(cdp, { exceptionId: 1, stackTrace: { callFrames: [frame('f')] } });

      vi.useFakeTimers();
      try {
        const pending = read(client);
        await vi.advanceTimersByTimeAsync(CONSOLE_STACK_MAP_TIMEOUT_MS + 1);
        const result = await pending;
        expect(result.content[1].text).toContain(`still being source-mapped after ${CONSOLE_STACK_MAP_TIMEOUT_MS}ms`);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
