// The text of a console entry, built from the remote objects Chrome sends with it. It follows the
// shape DevTools prints, with two differences on purpose (DevTools' RemoteObjectPreviewFormatter.ts):
// - The class name is always printed: `Array(2) [1, 2]` and `Object {a: 1}`, where DevTools prints
//   `(2) [1, 2]` and `{a: 1}`.
// - A string is quoted as JSON, so its escaping is defined.
const valueOfProperty = (p) => p.type === 'accessor' ? '(...)' : p.type === 'string' ? JSON.stringify(p.value) : (p.value ?? p.type);
// A Map or Set entry's string key or value arrives unquoted, in `description` (measured, Chrome 157).
// Only that measurement supports it: Runtime.ObjectPreview is experimental. If Chrome began to quote
// the description, such a string would print quoted twice.
const valueOfEntry = (v) => (v.type === 'string' ? JSON.stringify(v.description) : v.description);
// One line: `Array(2) [1, "b"]`, `Object {a: 1}`, `Map(1) {"k" => 1}`.
const previewText = (p) => {
    const isArray = p.subtype === 'array';
    const items = p.entries?.length
        ? p.entries.map((e) => (e.key ? `${valueOfEntry(e.key)} => ${valueOfEntry(e.value)}` : valueOfEntry(e.value)))
        : (p.properties ?? []).map((prop) => isArray ? valueOfProperty(prop) : `${prop.name}: ${valueOfProperty(prop)}`);
    if (p.overflow)
        items.push('…');
    // A Date or a RegExp has no properties to list; its description is the whole value.
    if (!items.length && (p.subtype === 'date' || p.subtype === 'regexp'))
        return p.description;
    return isArray ? `${p.description} [${items.join(', ')}]` : `${p.description} {${items.join(', ')}}`;
};
const describeArg = (a) => {
    if (!a)
        return '';
    if (a.type === 'string')
        return a.value;
    if (a.type === 'undefined')
        return 'undefined';
    if (a.unserializableValue !== undefined)
        return a.unserializableValue;
    if (a.subtype === 'null')
        return 'null';
    if (a.type === 'number' || a.type === 'boolean')
        return String(a.value);
    // A function's description is its whole source.
    if (a.type === 'function')
        return `ƒ ${(a.description ?? '').split('\n')[0]}`;
    // An Error's description is its message and stack, which is what DevTools prints for it.
    if (a.subtype === 'error')
        return a.description ?? 'Error';
    // A DOM node's description is its selector, such as `input#email`.
    if (a.subtype === 'node')
        return a.description ?? 'node';
    // An object in the history handed over at connect comes without a preview (measured, Chrome 157),
    // and prints as its class name only.
    if (a.preview)
        return previewText(a.preview);
    if (a.value !== undefined)
        return JSON.stringify(a.value);
    return a.description ?? a.type;
};
// The substitutions DevTools applies when the first argument is a string: %s %d %i %f %o %O, and
// %c (CSS), which prints nothing. Arguments left over are appended, separated by spaces.
// Modeled on format() in DevTools' front_end/panels/console/ConsoleFormat.ts.
export const formatArgs = (args) => {
    if (!args.length)
        return '';
    let next = 1;
    let head;
    if (args[0].type === 'string' && args[0].value.includes('%')) {
        head = args[0].value.replace(/%([sdifoOc%])/g, (match, f) => {
            if (f === '%')
                return '%';
            if (next >= args.length)
                return match;
            const a = args[next++];
            if (f === 'c')
                return '';
            if (f === 'd' || f === 'i' || f === 'f') {
                const n = Number(a.value ?? a.unserializableValue);
                return f === 'f' ? String(n) : String(Number.isFinite(n) ? Math.trunc(n) : n);
            }
            return describeArg(a);
        });
    }
    else {
        head = describeArg(args[0]);
    }
    return [head, ...args.slice(next).map(describeArg)].join(' ');
};
// "Uncaught Error: boom", as DevTools prints it. exceptionDetails.text is the "Uncaught" part, and
// for a syntax error already the whole line ("Uncaught SyntaxError: Unexpected token ';'").
//
// The stack lines of the description are dropped when the entry carries the stack itself. Chrome
// sends no stack with an exception thrown before the connection (measured, Chrome 157), and then
// the description's stack lines are the only stack there is, so they are kept.
export const exceptionText = (d) => {
    const text = d.text ?? 'Uncaught';
    const ex = d.exception;
    const message = ex?.description
        ? d.stackTrace?.callFrames?.length
            ? ex.description
                .split('\n')
                .filter((line) => !/^\s+at /.test(line))
                .join('\n')
            : ex.description
        : ex && describeArg(ex);
    if (!message || text.endsWith(message))
        return text;
    return `${text} ${message}`;
};
