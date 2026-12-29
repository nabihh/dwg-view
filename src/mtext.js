// AutoCAD text markup. Each output line is drawn with a single fillText call so that the
// browser can shape and reorder Arabic (and mixed Arabic/number) text correctly.

export function decodeControlCodes(s) {
  return String(s ?? '')
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/%%([cdpCDP])/g, (_, c) => ({ c: 'Ø', d: '°', p: '±' })[c.toLowerCase()])
    .replace(/%%[uoUO]/g, '')
    .replace(/%%(\d{3})/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/%%%/g, '%')
    .replace(/\^I/g, ' ')
    .replace(/\^[JM]/g, '');
}

/** MTEXT markup to [{text, color?, size, align?}] */
export function parseMText(raw) {
  const src = String(raw ?? '');
  const lines = [];
  let state = { color: undefined, size: 1, align: undefined };
  const stack = [];
  let line = null;
  const start = () => (line = { text: '', color: undefined, size: undefined, align: state.align });
  const push = (s) => {
    if (!line.text.trim() && s.trim()) {
      // the line takes the style of its first visible character
      line.color = state.color;
      line.size = state.size;
      line.align = state.align;
    }
    line.text += s;
  };
  const end = () => {
    line.size = line.size ?? state.size;
    line.text = decodeControlCodes(line.text);
    lines.push(line);
    start();
  };
  start();

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') stack.push({ ...state });
    else if (ch === '}') state = stack.pop() || state;
    else if (ch === '\n') end();
    else if (ch === '\\' && i + 1 < src.length) {
      const c = src[++i];
      const arg = () => {
        const j = src.indexOf(';', i + 1);
        if (j < 0) {
          i = src.length;
          return '';
        }
        const v = src.slice(i + 1, j);
        i = j;
        return v;
      };
      if (c === 'P' || c === 'N' || c === 'X') end();
      else if (c === '~') push('\u00a0');
      else if (c === '\\' || c === '{' || c === '}') push(c);
      else if ('LlOoKk'.includes(c)) continue;
      else if (c === 'S') {
        const [a, b] = arg().split(/[\^/#]/);
        const prefix = /\d$/.test(line.text) ? ' ' : '';
        push(prefix + (b?.trim() ? `${a.trim()}/${b.trim()}` : a));
      } else if (c === 'H') {
        const v = arg();
        const n = parseFloat(v);
        if (n > 0 && v.trim().endsWith('x')) state = { ...state, size: state.size * n };
      } else if (c === 'C') {
        const n = parseInt(arg(), 10);
        state = { ...state, color: n > 0 && n < 256 ? n : undefined };
      } else if (c === 'c') {
        const n = parseInt(arg(), 10);
        // stored as BGR
        if (Number.isFinite(n)) state = { ...state, color: 0x1000000 | ((n & 0xff) << 16) | (n & 0xff00) | ((n >> 16) & 0xff) };
      } else if (c === 'p') {
        const v = arg();
        const q = /q([lcrjd])/.exec(v);
        if (q) state = { ...state, align: { l: 'left', c: 'center', r: 'right' }[q[1]] };
        if (!line.text) line.align = state.align;
      } else if ('fFQWTA'.includes(c)) arg();
      else if (c === 'U' && src[i + 1] === '+') {
        push(String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)));
        i += 5;
      } else push('\\' + c);
    } else push(ch);
  }
  end();
  while (lines.length > 1 && !lines[lines.length - 1].text.trim()) lines.pop();
  return lines;
}
