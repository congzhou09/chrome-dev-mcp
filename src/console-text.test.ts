import { describe, it, expect } from 'vitest';
import { exceptionText, formatArgs } from './console-text.js';

const str = (value: string) => ({ type: 'string', value });
const num = (value: number) => ({ type: 'number', value, description: String(value) });

const object = (description: string, preview: Record<string, unknown>, subtype?: string) => ({
  type: 'object',
  ...(subtype && { subtype }),
  description,
  preview: { type: 'object', ...(subtype && { subtype }), description, overflow: false, properties: [], ...preview },
});

describe('formatArgs', () => {
  it('prints nothing for no arguments', () => {
    expect(formatArgs([])).toBe('');
  });

  it('joins the arguments with spaces when the first one has no %', () => {
    expect(formatArgs([str('a'), num(1), { type: 'boolean', value: true }])).toBe('a 1 true');
  });

  // DevTools substitutes only into a first argument that is a string.
  it('substitutes nothing when the first argument is not a string', () => {
    expect(formatArgs([num(1), str('%s'), str('x')])).toBe('1 %s x');
  });

  it('substitutes %s, %o and %O with the next argument, and appends the rest', () => {
    expect(formatArgs([str('%s / %o / %O'), str('a'), num(2), str('c'), str('d')])).toBe('a / 2 / c d');
  });

  it('truncates for %d and %i, and keeps the fraction for %f', () => {
    expect(formatArgs([str('%d %i %d %f'), num(3.7), num(3.7), num(-3.7), num(3.7)])).toBe('3 3 -3 3.7');
  });

  it('converts a non-number for %d and %f the way Number() does', () => {
    expect(
      formatArgs([str('%d %d %f'), str('42'), str('abc'), { type: 'number', unserializableValue: 'Infinity' }]),
    ).toBe('42 NaN Infinity');
  });

  it('prints nothing for %c, and does not pass its CSS on to the next specifier', () => {
    expect(formatArgs([str('%cred%s'), str('color: red'), str('!')])).toBe('red!');
  });

  it('prints %% as % without using an argument', () => {
    expect(formatArgs([str('100%% %s'), str('done')])).toBe('100% done');
  });

  it('leaves a specifier that has no argument left as it is', () => {
    expect(formatArgs([str('%s and %s'), str('one')])).toBe('one and %s');
  });

  it('leaves an unknown specifier as it is, without using an argument', () => {
    expect(formatArgs([str('%x %s'), str('a')])).toBe('%x a');
  });
});

describe('formatArgs, one argument', () => {
  const one = (arg: unknown) => formatArgs([str('%o'), arg]);

  it.each([
    ['undefined', { type: 'undefined' }, 'undefined'],
    ['null', { type: 'object', subtype: 'null', value: null }, 'null'],
    ['a BigInt', { type: 'bigint', unserializableValue: '10n', description: '10n' }, '10n'],
    ['-0', { type: 'number', unserializableValue: '-0', description: '-0' }, '-0'],
    ['a symbol', { type: 'symbol', description: 'Symbol(id)' }, 'Symbol(id)'],
    ['a DOM node', { type: 'object', subtype: 'node', description: 'input#email' }, 'input#email'],
  ])('prints %s', (_, arg, text) => {
    expect(one(arg)).toBe(text);
  });

  it('prints a string unquoted', () => {
    expect(one(str('hi'))).toBe('hi');
  });

  it("prints a function's first source line only", () => {
    expect(one({ type: 'function', description: 'function add(a, b) {\n  return a + b;\n}' })).toBe(
      'ƒ function add(a, b) {',
    );
  });

  it('prints an Error as its message and stack', () => {
    const description = 'TypeError: x is undefined\n    at f (app.js:1:1)';
    expect(one({ type: 'object', subtype: 'error', description })).toBe(description);
  });

  // The history handed over at connect carries objects without a preview.
  it('prints an object without a preview as its class name', () => {
    expect(one({ type: 'object', className: 'Foo', description: 'Foo' })).toBe('Foo');
  });

  it('prints an object that came by value as JSON', () => {
    expect(one({ type: 'object', value: { a: [1, 'x'] } })).toBe('{"a":[1,"x"]}');
  });
});

describe('formatArgs, previews', () => {
  const one = (arg: unknown) => formatArgs([str('%o'), arg]);

  it('quotes strings and lists the other properties by their preview value', () => {
    const arg = object('Object', {
      properties: [
        { name: 's', type: 'string', value: 'Ann' },
        { name: 'n', type: 'number', value: '7' },
        { name: 'o', type: 'object', value: 'Object' },
        { name: 'u', type: 'undefined' },
      ],
    });
    expect(one(arg)).toBe('Object {s: "Ann", n: 7, o: Object, u: undefined}');
  });

  // Chrome does not call a getter to build a preview, so an accessor has no value.
  it('prints an accessor as (...)', () => {
    expect(one(object('Foo', { properties: [{ name: 'size', type: 'accessor' }] }))).toBe('Foo {size: (...)}');
  });

  it('lists an array by value, and marks a truncated preview', () => {
    const arg = object(
      'Array(9)',
      {
        overflow: true,
        properties: [
          { name: '0', type: 'number', value: '1' },
          { name: '1', type: 'string', value: 'b' },
        ],
      },
      'array',
    );
    expect(one(arg)).toBe('Array(9) [1, "b", …]');
  });

  it('prints an empty array and an empty object', () => {
    expect(formatArgs([object('Array(0)', {}, 'array'), object('Object', {})])).toBe('Array(0) [] Object {}');
  });

  // A Map or a Set carries its contents in `entries`; its `properties` hold only `size`. The previews
  // are what Chrome 157 sent for `new Map([['k', 1], [{a: 1}, 'v']])` and `new Set(['s'])`.
  it('lists the entries of a Map and a Set instead of their properties, with strings quoted', () => {
    const entry = (type: string, description: string, properties: unknown[] = []) => ({
      type,
      description,
      overflow: false,
      properties,
    });
    const map = object(
      'Map(2)',
      {
        properties: [{ name: 'size', type: 'number', value: '2' }],
        entries: [
          { key: entry('string', 'k'), value: entry('number', '1') },
          { key: entry('object', 'Object', [{ name: 'a', type: 'number', value: '1' }]), value: entry('string', 'v') },
        ],
      },
      'map',
    );
    const set = object(
      'Set(1)',
      { properties: [{ name: 'size', type: 'number', value: '1' }], entries: [{ value: entry('string', 's') }] },
      'set',
    );
    expect(formatArgs([map, set])).toBe('Map(2) {"k" => 1, Object => "v"} Set(1) {"s"}');
  });

  it('prints a Date and a RegExp as their description alone', () => {
    expect(formatArgs([object('Tue Dec 08 2026', {}, 'date'), object('/a/g', {}, 'regexp')])).toBe(
      'Tue Dec 08 2026 /a/g',
    );
  });
});

describe('exceptionText', () => {
  const error = (description: string) => ({ type: 'object', subtype: 'error', description });
  const withStack = { stackTrace: { callFrames: [{ functionName: 'f' }] } };

  it('drops the stack lines of the message when the exception carries its stack', () => {
    expect(
      exceptionText({ text: 'Uncaught', exception: error('Error: boom\n    at f (app.js:1:1)'), ...withStack }),
    ).toBe('Uncaught Error: boom');
  });

  it('keeps every line of a multi-line message that is not a stack line', () => {
    expect(
      exceptionText({
        text: 'Uncaught',
        exception: error('Error: line 1\nline 2\n    at f (app.js:1:1)'),
        ...withStack,
      }),
    ).toBe('Uncaught Error: line 1\nline 2');
  });

  it('keeps the stack lines when the exception comes without a stack', () => {
    expect(exceptionText({ text: 'Uncaught', exception: error('Error: early\n    at boot (app.js:3:9)') })).toBe(
      'Uncaught Error: early\n    at boot (app.js:3:9)',
    );
  });

  // For a syntax error, `text` is already the whole line.
  it('does not repeat a message that the text already ends with', () => {
    const d = {
      text: "Uncaught SyntaxError: Unexpected token ';'",
      exception: error("SyntaxError: Unexpected token ';'"),
    };
    expect(exceptionText(d)).toBe("Uncaught SyntaxError: Unexpected token ';'");
  });

  it('prints a thrown value that is not an Error', () => {
    expect(exceptionText({ text: 'Uncaught (in promise)', exception: str('late') })).toBe('Uncaught (in promise) late');
    expect(exceptionText({ text: 'Uncaught', exception: num(42) })).toBe('Uncaught 42');
  });

  it('prints the text alone when there is no exception', () => {
    expect(exceptionText({ text: 'Uncaught' })).toBe('Uncaught');
  });

  it('starts with Uncaught when Chrome sends no text', () => {
    expect(exceptionText({ exception: error('Error: boom') })).toBe('Uncaught Error: boom');
  });
});
