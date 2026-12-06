import { runInNewContext } from 'node:vm';
import { describe, it, expect, vi } from 'vitest';
import {
  BRING_TO_FRONT_TIMEOUT_MS,
  FRAME_WAIT_TIMEOUT_MS,
  LAYOUT_METRICS_TIMEOUT_MS,
  LOADED_AT_TIMEOUT_MS,
  PAGE_COMMAND_TIMEOUT_MS,
  SCREENSHOT_TIMEOUT_MS,
} from '../constants.js';
import { makeMockClient, setupMcpClient } from '../test-helpers.js';

// A CDP command that never answers and never rejects — the shape every bound in this file
// exists for. A renderer blocked in a synchronous loop behaves exactly like this.
const neverAnswers = () => new Promise<any>(() => {});

// A PNG header and nothing after it. The screenshot tool reads delivered dimensions out of
// IHDR without decoding the image, so this is all a test needs to assert what the note says.
const pngHeader = (width: number, height: number): string => {
  const buf = Buffer.alloc(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
};

// Both rectangles Page.getLayoutMetrics reports, the second being the first in device
// pixels — the pair is what the tool reads the device scale factor out of.
const layoutMetrics = (cssWidth: number, cssHeight: number, dpr = 1, pageX = 0, pageY = 0) => ({
  cssLayoutViewport: { pageX, pageY, clientWidth: cssWidth, clientHeight: cssHeight },
  layoutViewport: {
    pageX: pageX * dpr,
    pageY: pageY * dpr,
    clientWidth: cssWidth * dpr,
    clientHeight: cssHeight * dpr,
  },
});

// What the page answers when screenshot asks it about itself. The ratio is kept separate
// from the layout metrics on purpose: under device emulation the two disagree, and which one
// the code believes is the difference between a correctly sized capture and a 3x-oversized
// one. `hidden` rides along in the same answer because a hidden tab has to be raised before
// it can be captured at all.
const reportsDpr = (value: unknown = 1, hidden = false) =>
  vi.fn().mockResolvedValue({ result: { value: { dpr: value, hidden } } });

// Same shape as the other screenshot tests, with the Page overrides they need. `dpr` is what
// the page reports; pass the one the metrics imply unless the test is about them disagreeing.
const withMetrics = (captureScreenshot: any, getLayoutMetrics: any, dpr: unknown = 1, hidden = false) =>
  makeMockClient(reportsDpr(dpr, hidden), captureScreenshot, {}, {}, {}, { getLayoutMetrics });

// Asserts the contract against the pixels Chrome will actually produce (css * dpr * scale)
// rather than against the scale factor — a test that restated the arithmetic would pass just
// as happily on a wrong formula. The long edge of what comes back is what the caller asked
// for, to within the rounding of a pixel.
const expectLongEdge = (clip: any, dpr: number, requested: number) => {
  const width = clip.width * dpr * clip.scale;
  const height = clip.height * dpr * clip.scale;
  expect(Math.max(width, height)).toBeCloseTo(requested, 0);
};

const clipOf = (captureScreenshot: any, call = 0) => captureScreenshot.mock.calls[call][0].clip;

describe('get_page_info', () => {
  const history = (currentIndex: number, entries: Array<{ url: string; title: string }>) =>
    vi.fn().mockResolvedValue({ currentIndex, entries });

  it('returns the current history entry, not the latest one', async () => {
    const getNavigationHistory = history(0, [
      { url: 'http://localhost:3000/', title: 'My Page Title' },
      { url: 'http://localhost:3000/forward', title: 'Forward' },
    ]);
    const client = await setupMcpClient(makeMockClient(undefined, undefined, {}, {}, {}, { getNavigationHistory }));

    const result = await client.callTool({ name: 'get_page_info', arguments: {} });

    expect(result.structuredContent).toEqual({ url: 'http://localhost:3000/', title: 'My Page Title' });
    expect(JSON.parse((result.content as any)[0].text)).toEqual(result.structuredContent);
  });

  it("reports the document's time origin as loadedAt", async () => {
    const origin = Date.UTC(2026, 10, 26, 3, 12, 0, 500);
    const evaluate = vi.fn().mockResolvedValue({ result: { type: 'number', value: origin } });
    const getNavigationHistory = history(0, [{ url: 'http://localhost:3000/', title: 'App' }]);
    const client = await setupMcpClient(makeMockClient(evaluate, undefined, {}, {}, {}, { getNavigationHistory }));

    const result = await client.callTool({ name: 'get_page_info', arguments: {} });

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ expression: 'performance.timeOrigin', disableBreaks: true }),
    );
    expect(result.structuredContent).toEqual({
      url: 'http://localhost:3000/',
      title: 'App',
      loadedAt: '2026-11-26T03:12:00.500Z',
    });
    expect(result.content).toHaveLength(1);
  });

  // The whole reason for reading history: a renderer stuck in a loop or on a dialog never
  // answers Runtime.evaluate, and url and title must not depend on it.
  it('answers without loadedAt, after a short bound, when the page does not respond', async () => {
    const getNavigationHistory = history(0, [{ url: 'http://localhost:3000/', title: '' }]);
    const client = await setupMcpClient(
      makeMockClient(vi.fn(neverAnswers), undefined, {}, {}, {}, { getNavigationHistory }),
    );

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'get_page_info', arguments: {} });
      await vi.advanceTimersByTimeAsync(LOADED_AT_TIMEOUT_MS + 1);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ url: 'http://localhost:3000/', title: '' });
      expect((result.content as any)[1].text).toContain(`did not answer within ${LOADED_AT_TIMEOUT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says why loadedAt is missing when reading it fails', async () => {
    const evaluate = vi.fn().mockRejectedValue(new Error('Cannot find default execution context'));
    const getNavigationHistory = history(0, [{ url: 'http://localhost:3000/', title: '' }]);
    const client = await setupMcpClient(makeMockClient(evaluate, undefined, {}, {}, {}, { getNavigationHistory }));

    const result = await client.callTool({ name: 'get_page_info', arguments: {} });

    expect(result.structuredContent).toEqual({ url: 'http://localhost:3000/', title: '' });
    expect((result.content as any)[1].text).toContain('Cannot find default execution context');
  });

  it('returns not-connected message with isError when Chrome is unavailable', async () => {
    const client = await setupMcpClient(null);
    const result = await client.callTool({ name: 'get_page_info', arguments: {} });
    expect((result.content as any)[0].text).toMatch(/Chrome is not connected/);
    expect(result.isError).toBe(true);
  });

  it('reports a command that never answers instead of hanging', async () => {
    const client = await setupMcpClient(
      makeMockClient(undefined, undefined, {}, {}, {}, { getNavigationHistory: vi.fn(neverAnswers) }),
    );

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'get_page_info', arguments: {} });
      await vi.advanceTimersByTimeAsync(PAGE_COMMAND_TIMEOUT_MS + 1);
      const result = await pending;

      expect(result.isError).toBe(true);
      expect((result.content as any)[0].text).toContain(`did not answer within ${PAGE_COMMAND_TIMEOUT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('get_html', () => {
  // The truncation happens in the page, so that is where it has to be asserted: a test that
  // only checked the returned length would still pass if the slice moved back to this side
  // and started transferring whole documents again.
  it('asks the page for the first 20000 chars rather than truncating on arrival', async () => {
    const evaluate = vi.fn().mockResolvedValue({ result: { value: { html: 'a'.repeat(20000), totalLength: 20000 } } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    await client.callTool({ name: 'get_html', arguments: {} });

    const { expression } = evaluate.mock.calls[0][0];
    expect(expression).toContain('outerHTML');
    expect(expression).toContain('slice(0, 20000)');
    expect(expression).toContain('totalLength: html.length');
  });

  it('marks a truncated document with how much was cut and its real length', async () => {
    const evaluate = vi
      .fn()
      .mockResolvedValue({ result: { value: { html: 'a'.repeat(20000), totalLength: 1234567 } } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({ name: 'get_html', arguments: {} });

    const text = (result.content as any)[0].text as string;
    expect(text.startsWith('a'.repeat(20000))).toBe(true);
    expect(text).toContain('+1214567 chars truncated');
    expect(text).toContain('document is 1234567 characters');
  });

  // A page that is exactly at the limit is not truncated, and must not claim to be.
  it('adds no marker when the whole document fits', async () => {
    const evaluate = vi.fn().mockResolvedValue({ result: { value: { html: 'a'.repeat(20000), totalLength: 20000 } } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({ name: 'get_html', arguments: {} });

    expect((result.content as any)[0].text).toBe('a'.repeat(20000));
  });
});

describe('get_computed_style', () => {
  it('returns styles in both content text and structuredContent', async () => {
    const style = {
      display: 'flex',
      position: 'relative',
      overflow: 'hidden',
    };
    const evaluate = vi.fn().mockResolvedValue({ result: { value: style } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({
      name: 'get_computed_style',
      arguments: { selector: '#app', properties: ['display', 'position', 'overflow'] },
    });

    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(style, null, 2) }]);
    expect(result.structuredContent).toEqual({ styles: style });
    expect(result.isError).toBeFalsy();
  });

  it('explains empty values in the result when there is one', async () => {
    const style = { color: 'rgb(0, 0, 0)', border: '', colour: '' };
    const evaluate = vi.fn().mockResolvedValue({ result: { value: style } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({
      name: 'get_computed_style',
      arguments: { selector: '#app', properties: ['color', 'border', 'colour'] },
    });

    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(style, null, 2) },
      {
        type: 'text',
        text: expect.stringMatching(
          /^An unknown property comes back as an empty string\. So does a shorthand .*longhands instead\.$/,
        ),
      },
    ]);
    expect(result.structuredContent).toEqual({ styles: style });
  });

  it('sets isError with a not-found message when element does not match', async () => {
    const evaluate = vi.fn().mockResolvedValue({ result: { value: null } });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({
      name: 'get_computed_style',
      arguments: { selector: '.nonexistent', properties: ['display'] },
    });

    const text = (result.content as any)[0].text as string;
    expect(text).toMatch(/^No element matches selector: \.nonexistent\. /);
    // The element may well exist where querySelector does not look, so the message says where that is.
    expect(text).toContain('shadow roots');
    expect(text).toContain('pseudo-element');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  // Without this check, the undefined value of a thrown querySelector reached the outputSchema, and
  // the caller got a protocol error about `styles` instead of one about the selector.
  it("reports an invalid selector with the first line of Chrome's error", async () => {
    const evaluate = vi.fn().mockResolvedValue({
      result: { type: 'object', subtype: 'error', className: 'SyntaxError' },
      exceptionDetails: {
        text: 'Uncaught',
        exception: {
          description:
            "SyntaxError: Failed to execute 'querySelector' on 'Document': '#123' is not a valid selector.\n" +
            '    at <anonymous>:3:31\n    at <anonymous>:11:11',
        },
      },
    });
    const client = await setupMcpClient(makeMockClient(evaluate));

    const result = await client.callTool({
      name: 'get_computed_style',
      arguments: { selector: '#123', properties: ['display'] },
    });

    expect(result.content).toEqual([
      {
        type: 'text',
        text: "SyntaxError: Failed to execute 'querySelector' on 'Document': '#123' is not a valid selector.",
      },
    ]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  // The values are read in the page, so the expression itself is run here, against a stand-in for
  // the style object: kebab-case through getPropertyValue, camelCase as a property, and the style
  // object's own members (`length` is a number in Chrome, `item` a function) never as a value.
  it('reads each name as a CSS property and returns only strings', async () => {
    const evaluate = vi.fn().mockResolvedValue({ result: { value: {} } });
    const client = await setupMcpClient(makeMockClient(evaluate));
    const properties = ['display', 'backgroundColor', 'colour', 'length', 'item'];

    await client.callTool({ name: 'get_computed_style', arguments: { selector: '#app', properties } });

    const style = {
      getPropertyValue: (name: string) => (name === 'display' ? 'flex' : ''),
      backgroundColor: 'rgb(1, 2, 3)',
      length: 481,
      item: () => '',
    };
    const page = { document: { querySelector: () => ({}) }, getComputedStyle: () => style };
    const value = runInNewContext(evaluate.mock.calls[0][0].expression, page);
    expect(JSON.parse(JSON.stringify(value))).toEqual({
      display: 'flex',
      backgroundColor: 'rgb(1, 2, 3)',
      colour: '',
      length: '',
      item: '',
    });
  });
});

// A pause left pending on an idle page lands at the next statement that runs, and evaluating an
// expression runs one. A read this server makes for itself must not be where it lands.
describe('a pending pause', () => {
  it('cannot land in a read of the page, only in an evaluate_js expression', async () => {
    const evaluate = vi.fn();
    const client = await setupMcpClient(makeMockClient(evaluate));
    const reads: Array<[string, Record<string, unknown>, unknown]> = [
      ['get_html', {}, { html: '<html></html>', totalLength: 13 }],
      ['get_computed_style', { selector: '#app', properties: ['display'] }, { display: 'block' }],
      ['get_inspected_element', {}, null],
    ];
    for (const [name, args, value] of reads) {
      evaluate.mockClear().mockResolvedValue({ result: { value } });
      await client.callTool({ name, arguments: args });
      expect(evaluate, name).toHaveBeenCalledWith(expect.objectContaining({ disableBreaks: true }));
    }

    evaluate.mockClear().mockResolvedValue({ result: { type: 'number', value: 1 } });
    await client.callTool({ name: 'evaluate_js', arguments: { expression: '1' } });
    expect(evaluate.mock.calls[0][0]).not.toHaveProperty('disableBreaks');
  });
});

describe('screenshot', () => {
  it('returns base64 image content', async () => {
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngBase64 });
    const client = await setupMcpClient(makeMockClient(reportsDpr(1), captureScreenshot));

    const result = await client.callTool({ name: 'screenshot', arguments: {} });

    expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: pngBase64, mimeType: 'image/png' }]);
  });

  it('does not touch the foreground tab when the capture answers', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = makeMockClient(reportsDpr(1), captureScreenshot);
    const client = await setupMcpClient(cdp);

    await client.callTool({ name: 'screenshot', arguments: {} });

    expect((cdp as any).Page.bringToFront).not.toHaveBeenCalled();
  });

  // The recovery that matters: a tab producing no frames answers the capture with nothing at
  // all, and bringing it forward is what makes the compositor produce one — for the request
  // already in flight. Measured against a minimised window, a SECOND request sent while the
  // first was pending came back in 62ms with 100% of its pixels from elsewhere, so the mock
  // here answers only the original call, exactly as Chrome did.
  it('waits on the same capture again after bringing the tab to the front', async () => {
    let paint: (() => void) | undefined;
    const captureScreenshot = vi.fn(
      () =>
        new Promise((resolve) => {
          paint = () => resolve({ data: 'aGk=' });
        }),
    );
    const bringToFront = vi.fn(async () => paint?.());
    const cdp = makeMockClient(reportsDpr(1), captureScreenshot, {}, {}, {}, { bringToFront });
    const client = await setupMcpClient(cdp);

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'screenshot', arguments: {} });
      await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS + 1);
      const result = await pending;

      expect(bringToFront).toHaveBeenCalledTimes(1);
      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(result.isError).toBeFalsy();
      expect((result.content as any)[0]).toEqual({ type: 'image', data: 'aGk=', mimeType: 'image/png' });
      expect((result.content as any)[1].text).toContain('raised in its window');
    } finally {
      vi.useRealTimers();
    }
  });

  // The invariant that keeps a wrong image impossible: however long this waits, exactly one
  // capture is ever sent to the target.
  it('never sends a second capture, even when the wait runs out twice', async () => {
    const captureScreenshot = vi.fn(neverAnswers);
    const client = await setupMcpClient(makeMockClient(reportsDpr(1), captureScreenshot));

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'screenshot', arguments: {} });
      await vi.advanceTimersByTimeAsync((SCREENSHOT_TIMEOUT_MS + 1) * 2);
      const result = await pending;

      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect((result.content as any)[0].text).toContain('after the tab was brought to the front');
    } finally {
      vi.useRealTimers();
    }
  });

  // A hidden tab is not painting, so the capture sent to it would sit there until the bound
  // below ran out. Asking the page whether it is hidden costs nothing extra — the same
  // evaluate already fetches the pixel ratio — and turns that stall into a raise.
  it('raises a hidden tab and waits for a frame before capturing it', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(300, 120) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)), 1, true);
    const bringToFront = vi.fn().mockResolvedValue({});
    (cdp as any).Page.bringToFront = bringToFront;
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 300, height: 120 } },
    });

    expect(bringToFront).toHaveBeenCalledTimes(1);
    const evaluate = (cdp as any).Runtime.evaluate;
    const frameWait = evaluate.mock.calls.find(([a]: [any]) => a.expression.includes('requestAnimationFrame'));
    expect(frameWait?.[0]).toMatchObject({ awaitPromise: true, disableBreaks: true });
    // No function of its own for the frames to call, which a pending pause would land in.
    expect(frameWait?.[0].expression).not.toMatch(/requestAnimationFrame\(\s*(\(|function)/);
    // The order is the whole point: raised, painted, then captured.
    expect(bringToFront.mock.invocationCallOrder[0]).toBeLessThan(captureScreenshot.mock.invocationCallOrder[0]);
    expect((result.content as any)[1].text).toContain('raised in its window');
  });

  // The converse, so the raise cannot quietly become unconditional: a tab already on screen
  // is left alone, and the note says nothing about the browser.
  it('leaves a visible tab where it is', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(300, 120) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 300, height: 120 } },
    });

    expect((cdp as any).Page.bringToFront).not.toHaveBeenCalled();
    expect(result.content).toHaveLength(1);
  });

  // The frame wait is an optimisation, not a gate. A tab that answers the raise but never
  // paints must still reach the capture, where the real bound and its error message live.
  it('captures anyway when the raised tab never reports a frame', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(300, 120) });
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce({ result: { value: { dpr: 1, hidden: true } } })
      .mockImplementation(neverAnswers);
    const getLayoutMetrics = vi.fn().mockResolvedValue(layoutMetrics(1000, 800));
    const cdp = makeMockClient(evaluate, captureScreenshot, {}, {}, {}, { getLayoutMetrics });
    const client = await setupMcpClient(cdp);

    vi.useFakeTimers();
    try {
      const pending = client.callTool({
        name: 'screenshot',
        arguments: { region: { x: 0, y: 0, width: 300, height: 120 } },
      });
      await vi.advanceTimersByTimeAsync(FRAME_WAIT_TIMEOUT_MS + 1);
      const result = await pending;

      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(result.isError).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  // The invariant behind the queue, and the one an agent breaks constantly: several crops
  // asked for in one message. Measured against Chrome, four captures issued together came
  // back with three of the four showing another call's rectangle, so overlap is not allowed
  // to happen at all — the second capture is not sent until the first has answered.
  it('never lets two captures overlap', async () => {
    const answer: Array<() => void> = [];
    const captureScreenshot = vi.fn(
      () =>
        new Promise((resolve) => {
          answer.push(() => resolve({ data: 'aGk=' }));
        }),
    );
    const client = await setupMcpClient(makeMockClient(reportsDpr(1), captureScreenshot));

    const first = client.callTool({ name: 'screenshot', arguments: {} });
    const second = client.callTool({ name: 'screenshot', arguments: {} });

    await vi.waitFor(() => expect(captureScreenshot).toHaveBeenCalledTimes(1));
    // The second call has had every chance to reach Chrome by now, and must not have.
    await new Promise((r) => setTimeout(r, 20));
    expect(captureScreenshot).toHaveBeenCalledTimes(1);

    answer[0]();
    await first;
    await vi.waitFor(() => expect(captureScreenshot).toHaveBeenCalledTimes(2));
    answer[1]();
    const result: any = await second;
    expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
  });

  // bringToFront is handled off the page's main thread, so it answering nothing means the
  // target itself is gone — a different message from "the tab is not producing frames".
  it('reports separately when the tab cannot even be brought to the front', async () => {
    const captureScreenshot = vi.fn(neverAnswers);
    const client = await setupMcpClient(
      makeMockClient(reportsDpr(1), captureScreenshot, {}, {}, {}, { bringToFront: vi.fn(neverAnswers) }),
    );

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'screenshot', arguments: {} });
      await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS + BRING_TO_FRONT_TIMEOUT_MS + 2);
      const result = await pending;

      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect((result.content as any)[0].text).toContain('could not be brought');
    } finally {
      vi.useRealTimers();
    }
  });

  // The default is the tab's own pixels, and it has to cost nothing: no clip, no note, and
  // not even the round-trip that asking for a size would need.
  it('captures natively and asks nothing of the page when maxEdge is omitted', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2));
    const cdp = withMetrics(captureScreenshot, getLayoutMetrics, 2);
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({ name: 'screenshot', arguments: {} });

    expect(getLayoutMetrics).not.toHaveBeenCalled();
    expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
  });

  // -1 is the documented default rather than a second code path, so it has to behave exactly
  // as omitting it does.
  it.each([
    ['the documented -1', -1],
    ['zero', 0],
  ])('captures natively for %s', async (_label, maxEdge) => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2));
    const client = await setupMcpClient(withMetrics(captureScreenshot, getLayoutMetrics, 2));

    const result = await client.callTool({ name: 'screenshot', arguments: { maxEdge } });

    expect(getLayoutMetrics).not.toHaveBeenCalled();
    expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
  });

  // The whole point of the parameter: the long edge of what comes back is the number asked
  // for, whatever the display's scale factor does to the native size in between.
  it('scales the long edge to the requested size on a HiDPI tab', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(1200, 750) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2)), 2);
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1200 } });

    const clip = clipOf(captureScreenshot);
    expect(clip).toMatchObject({ x: 0, y: 0, width: 1440, height: 900 });
    // Native long edge is 1440 * 2 = 2880, so the requested 1200 is 1200/2880 of it.
    expectLongEdge(clip, 2, 1200);
    const [image, note] = result.content as any[];
    expect(image).toEqual({ type: 'image', data: pngHeader(1200, 750), mimeType: 'image/png' });
    expect(note.text).toContain('1200x750');
    expect(note.text).toContain('maxEdge');
  });

  // Portrait viewports exist (phone emulation, a tall narrow window), and the cap is on the
  // long edge whichever axis that turns out to be.
  it('measures the long edge against height when height is the longer side', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(800, 2000)));
    const client = await setupMcpClient(cdp);

    await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1000 } });

    const clip = clipOf(captureScreenshot);
    expect(clip).toMatchObject({ x: 0, y: 0, width: 800, height: 2000 });
    expectLongEdge(clip, 1, 1000);
    expect(clip.height * clip.scale).toBeCloseTo(1000, 0);
  });

  // A ceiling, never a target: a tab smaller than the request cannot be enlarged, and
  // asking for more must not produce an upscaled, blurrier image than the native one.
  it.each([
    ['above the native size', 4000],
    ['exactly at the native size', 1440],
  ])('returns native pixels untouched for a maxEdge %s', async (_label, maxEdge) => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({ name: 'screenshot', arguments: { maxEdge } });

    expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
  });

  // The regression this guards is silent and total: clip coordinates are document-relative,
  // so a scrolled page clipped at the origin comes back showing the top of the document
  // instead of what is on screen — the wrong screenshot, with nothing about it looking wrong.
  it('clips at the scroll offset rather than the document origin', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1600, 900, 1.5, 0, 731)), 1.5);
    const client = await setupMcpClient(cdp);

    await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1200 } });

    const clip = clipOf(captureScreenshot);
    expect(clip).toMatchObject({ x: 0, y: 731, width: 1600, height: 900 });
    expectLongEdge(clip, 1.5, 1200);
  });

  // Device emulation (DevTools' device toolbar, or another CDP client on the same tab) is a
  // state this server has to assume it may arrive into. Under it, layoutViewport keeps
  // reporting the host display's scale factor while the capture uses the emulated one —
  // measured 1.251 vs 1.0 on a 1.25x display. Believing the metrics there mis-sizes the clip.
  it('believes the page over the device-pixel rectangle when emulation makes them disagree', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    // The metrics imply 2x; the page — emulated — reports 1x, and 1x is what the capture uses.
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1600, 900, 2)), 1);
    const client = await setupMcpClient(cdp);

    await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1000 } });

    expectLongEdge(clipOf(captureScreenshot), 1, 1000);
  });

  // When the page cannot answer, the deprecated rectangle is the only source left, and it is
  // the right one whenever nothing is emulating.
  it('falls back to the device-pixel rectangle when the page reports no usable ratio', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2)), 'not-a-number');
    const client = await setupMcpClient(cdp);

    await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1200 } });

    expectLongEdge(clipOf(captureScreenshot), 2, 1200);
  });

  // Neither source available: no device-pixel rectangle, and the page did not answer either.
  // The fallback has to be the one that returns a correct image at the wrong size rather
  // than a blurred one, so 1:1 — which under-states a HiDPI native size and therefore
  // overshoots the request rather than cutting into it.
  it('assumes 1:1 when neither the page nor the metrics report a ratio', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockResolvedValue({
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 2000, clientHeight: 1000 },
    });
    const client = await setupMcpClient(withMetrics(captureScreenshot, getLayoutMetrics, undefined));

    await client.callTool({ name: 'screenshot', arguments: { maxEdge: 1000 } });

    expectLongEdge(clipOf(captureScreenshot), 1, 1000);
  });

  // Sizing is best-effort and capturing is the job: metrics that never answer must cost one
  // short bound and then get out of the way, not fail a screenshot that was going to work.
  it('falls through to a native capture when the size probe never answers', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const client = await setupMcpClient(withMetrics(captureScreenshot, vi.fn(neverAnswers)));

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'screenshot', arguments: { maxEdge: 800 } });
      await vi.advanceTimersByTimeAsync(LAYOUT_METRICS_TIMEOUT_MS + 1);
      const result = await pending;

      expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls through to a native capture when the size probe rejects', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockRejectedValue(new Error('Page domain not enabled'));
    const client = await setupMcpClient(withMetrics(captureScreenshot, getLayoutMetrics));

    const result = await client.callTool({ name: 'screenshot', arguments: { maxEdge: 800 } });

    expect(captureScreenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
  });

  // A clipped capture recovered this way is the one the bug was about: the clip belongs to
  // the request that was already sent, so raising the tab cannot hand back a differently
  // sized image, and there is no second request for it to belong to.
  it('keeps the clip through a recovery without sending a second request', async () => {
    let paint: (() => void) | undefined;
    const captureScreenshot = vi.fn(
      () =>
        new Promise((resolve) => {
          paint = () => resolve({ data: pngHeader(1200, 750) });
        }),
    );
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2)), 2);
    (cdp as any).Page.bringToFront = vi.fn(async () => paint?.());
    const client = await setupMcpClient(cdp);

    vi.useFakeTimers();
    try {
      const pending = client.callTool({ name: 'screenshot', arguments: { maxEdge: 1200 } });
      await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS + 1);
      const result = await pending;

      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expectLongEdge(clipOf(captureScreenshot, 0), 2, 1200);
      expect((result.content as any)[1].text).toContain('1200x750');
    } finally {
      vi.useRealTimers();
    }
  });

  // The reason `region` exists: a question about exact pixels is almost always about one
  // element, and a small native-size crop of it costs a fraction of the whole viewport.
  it('captures just the requested rectangle at native size', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(96, 32) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 412, y: 118, width: 96, height: 32 } },
    });

    expect(captureScreenshot).toHaveBeenCalledWith({
      format: 'png',
      clip: { x: 412, y: 118, width: 96, height: 32, scale: 1 },
    });
    // Nothing was scaled and nothing was cut, so the result carries no note.
    expect(result.content).toEqual([{ type: 'image', data: pngHeader(96, 32), mimeType: 'image/png' }]);
  });

  // The whole point of taking viewport coordinates: a getBoundingClientRect() box can be
  // handed over untouched, and this server adds the scroll offset CDP's clip needs. Getting
  // this backwards would photograph the top of the document on every scrolled page.
  it('adds the scroll offset to a viewport-relative region', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 1, 0, 731)));
    const client = await setupMcpClient(cdp);

    await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 40, y: 60, width: 200, height: 100 } },
    });

    expect(clipOf(captureScreenshot)).toMatchObject({ x: 40, y: 791, width: 200, height: 100 });
  });

  // getBoundingClientRect() returns fractional CSS pixels, so the common case is fractional
  // input; rounding it here would move the crop off the element by up to a pixel, which is
  // exactly the error a pixel-exact capture is being taken to investigate.
  it('passes a fractional rect through without rounding it', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900)));
    const client = await setupMcpClient(cdp);

    await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 412.5, y: 118.25, width: 96.5, height: 32.75 } },
    });

    expect(clipOf(captureScreenshot)).toMatchObject({ x: 412.5, y: 118.25, width: 96.5, height: 32.75 });
  });

  it('caps the region rather than the viewport when maxEdge is given too', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(200, 100) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1440, 900, 2)), 2);
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 400, height: 200 }, maxEdge: 200 },
    });

    const clip = clipOf(captureScreenshot);
    expect(clip).toMatchObject({ x: 0, y: 0, width: 400, height: 200 });
    // The region is 400 CSS px wide on a 2x tab, so 800 native px, and 200 is a quarter of it.
    expectLongEdge(clip, 2, 200);
    expect((result.content as any)[1].text).toContain('downscaled');
  });

  // An element flush against the edge, or half scrolled out, is ordinary — too ordinary to
  // fail over. The part that exists is returned, and the caller is told it was cut so the
  // image is never quietly narrower than what was asked for.
  it('cuts a region that runs past the viewport and says so', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 900, y: 700, width: 400, height: 400 } },
    });

    expect(clipOf(captureScreenshot)).toMatchObject({ x: 900, y: 700, width: 100, height: 100 });
    // The rect itself, not just the fact of cutting: without it the caller cannot say which
    // CSS coordinate the image's top-left corner is.
    expect((result.content as any)[1].text).toContain('cut to 100x100 CSS px at (900,700)');
  });

  // The origin the note reports is the one the caller passed — viewport-relative — and it is
  // the cut, not the requested, origin. On a scrolled page the clip is in document
  // coordinates, so reporting that number back would be off by the scroll offset.
  it('reports the cut rect in the viewport-relative coordinates the region was given in', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800, 1, 0, 500)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: -40, y: -60, width: 200, height: 200 } },
    });

    expect(clipOf(captureScreenshot)).toMatchObject({ x: 0, y: 500, width: 160, height: 140 });
    expect((result.content as any)[1].text).toContain('cut to 160x140 CSS px at (0,0)');
  });

  // The feedback this answers: a 300x120 CSS region came back 375x150 with nothing said, so
  // the only way back to CSS coordinates was to divide the two sizes and hope.
  it('states the CSS-to-image pixel factor when a region is not delivered 1:1', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(375, 150) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800, 1.25)), 1.25);
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 20, y: 40, width: 300, height: 120 } },
    });

    const text = (result.content as any)[1].text;
    expect(text).toContain('375x150 image covers 300x120 CSS px at (20,40)');
    expect(text).toContain('1 CSS px = 1.25 image px');
  });

  // Nothing surprising happened, so nothing is said: an unmarked image is exactly the rect
  // that was asked for, at one image pixel per CSS pixel.
  it('says nothing about a region delivered 1:1 and uncut', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(300, 120) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 20, y: 40, width: 300, height: 120 } },
    });

    expect(result.content).toHaveLength(1);
  });

  // Both notes fire together, and the size is stated once — the mapping note carries it, so
  // the maxEdge note is left with the advice that is its own job.
  it('does not restate the delivered size in both notes', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: pngHeader(200, 100) });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 400, height: 200 }, maxEdge: 200 },
    });

    const text = (result.content as any)[1].text;
    expect(text.match(/200x100/g)).toHaveLength(1);
    expect(text).toContain('1 CSS px = 0.5 image px');
    expect(text).toContain('maxEdge');
  });

  // Negative coordinates are what getBoundingClientRect() reports for something scrolled off
  // the top, so they are input, not nonsense — the visible remainder is the answer.
  it('cuts a region that starts above the viewport', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800, 1, 0, 500)));
    const client = await setupMcpClient(cdp);

    await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: -30, width: 200, height: 100 } },
    });

    // Document y is the scroll offset itself; the 30px above the fold are gone.
    expect(clipOf(captureScreenshot)).toMatchObject({ x: 0, y: 500, width: 200, height: 70 });
  });

  it('reports a region that is entirely off screen instead of capturing something else', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 1200, y: 100, width: 300, height: 200 } },
    });

    expect(result.isError).toBe(true);
    expect((result.content as any)[0].text).toContain('entirely outside');
    expect(captureScreenshot).not.toHaveBeenCalled();
  });

  // The asymmetry that matters: an unmeasurable viewport costs `maxEdge` only size, so it
  // degrades to native. A region placed without the viewport would be a picture of the wrong
  // part of the page, and nothing in the image would reveal it — so that one fails loudly.
  it('fails rather than guessing a region when the viewport cannot be measured', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const client = await setupMcpClient(withMetrics(captureScreenshot, vi.fn(neverAnswers)));

    vi.useFakeTimers();
    try {
      const pending = client.callTool({
        name: 'screenshot',
        arguments: { region: { x: 0, y: 0, width: 100, height: 100 } },
      });
      await vi.advanceTimersByTimeAsync(LAYOUT_METRICS_TIMEOUT_MS + 1);
      const result = await pending;

      expect(result.isError).toBe(true);
      expect((result.content as any)[0].text).toContain('region');
      expect((result.content as any)[0].text).toContain(`within ${LAYOUT_METRICS_TIMEOUT_MS}ms`);
      expect(captureScreenshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The same refusal, reached the other two ways. What the caller does next differs by cause
  // — retry, enable the domain, raise the tab — so blaming the clock for a domain that was
  // never enabled sends them looking in the wrong place.
  it('says the metrics call failed, not that it timed out, when it rejects', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockRejectedValue(new Error('Page domain not enabled'));
    const client = await setupMcpClient(withMetrics(captureScreenshot, getLayoutMetrics));

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 100, height: 100 } },
    });

    expect(result.isError).toBe(true);
    expect((result.content as any)[0].text).toContain('Page domain not enabled');
    expect((result.content as any)[0].text).not.toContain(`${LAYOUT_METRICS_TIMEOUT_MS}ms`);
    expect(captureScreenshot).not.toHaveBeenCalled();
  });

  it('says the viewport was unusable when the metrics answer without one', async () => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const getLayoutMetrics = vi.fn().mockResolvedValue({
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 0, clientHeight: 0 },
    });
    const client = await setupMcpClient(withMetrics(captureScreenshot, getLayoutMetrics));

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { region: { x: 0, y: 0, width: 100, height: 100 } },
    });

    expect(result.isError).toBe(true);
    expect((result.content as any)[0].text).toContain('without a usable layout viewport');
    expect((result.content as any)[0].text).not.toContain(`${LAYOUT_METRICS_TIMEOUT_MS}ms`);
    expect(captureScreenshot).not.toHaveBeenCalled();
  });

  // A zero-area rect cannot be captured and is almost certainly a bug upstream (an element
  // with display:none reports one), so the schema rejects it before a CDP round-trip.
  it.each([
    ['zero width', { x: 0, y: 0, width: 0, height: 100 }],
    ['negative height', { x: 0, y: 0, width: 100, height: -5 }],
  ])('rejects a region with %s', async (_label, region) => {
    const captureScreenshot = vi.fn().mockResolvedValue({ data: 'aGk=' });
    const cdp = withMetrics(captureScreenshot, vi.fn().mockResolvedValue(layoutMetrics(1000, 800)));
    const client = await setupMcpClient(cdp);

    const result = await client.callTool({ name: 'screenshot', arguments: { region } });

    expect(result.isError).toBe(true);
    expect(captureScreenshot).not.toHaveBeenCalled();
  });
});

describe('get_inspected_element', () => {
  it('returns element info when window.$0 is set, and says to read more of it through window.$0', async () => {
    const elementData = {
      tagName: 'div',
      id: 'app',
      className: 'container',
      attributes: { id: 'app', class: 'container' },
      outerHTML: '<div id="app" class="container"></div>',
    };
    const evaluate = vi.fn().mockResolvedValue({ result: { value: elementData } });
    const mcpClient = await setupMcpClient(makeMockClient(evaluate));

    const result = await mcpClient.callTool({ name: 'get_inspected_element', arguments: {} });

    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(elementData, null, 2) },
      { type: 'text', text: expect.stringContaining('evaluate_js, e.g. `getComputedStyle(window.$0).color`') },
    ]);
    expect(result.structuredContent).toEqual(elementData);
  });

  it('returns guidance message when window.$0 is not set', async () => {
    const evaluate = vi.fn().mockResolvedValue({ result: { value: null } });
    const mcpClient = await setupMcpClient(makeMockClient(evaluate));

    const result = await mcpClient.callTool({ name: 'get_inspected_element', arguments: {} });

    expect((result.content as any)[0].text).toMatch(/window\.\$0 = \$0/);
  });

  // The expression itself is run here, against a marked element the page has removed.
  it('reports a marked element the page has since removed', async () => {
    class Element {}
    const removed = Object.assign(new Element(), {
      isConnected: false,
      tagName: 'SPAN',
      className: 'label',
      attributes: [{ name: 'class', value: 'label' }],
      outerHTML: '<span class="label">B</span>',
    });
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
      result: { value: runInNewContext(expression, { window: { $0: removed }, Element }) },
    }));
    const mcpClient = await setupMcpClient(makeMockClient(evaluate));

    const result = await mcpClient.callTool({ name: 'get_inspected_element', arguments: {} });

    expect((result.content as any)[0].text).toMatch(
      /^The marked element has been removed from the page\. If another element replaced it, .*window\.\$0 = \$0/,
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it('returns not-connected message with isError when Chrome is unavailable', async () => {
    const mcpClient = await setupMcpClient(null);

    const result = await mcpClient.callTool({ name: 'get_inspected_element', arguments: {} });

    expect((result.content as any)[0].text).toMatch(/Chrome is not connected/);
    expect(result.isError).toBe(true);
  });
});
