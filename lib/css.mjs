// CSS / SCSS から「色が入っているカスタムプロパティ(--name: #xxx)」を探す。
// こちらも元ソース上の位置だけを返し、値の部分だけを差し替える。

const NAMED = new Set(
  ('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
  'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray ' +
  'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
  'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue ' +
  'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
  'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
  'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
  'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue ' +
  'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred ' +
  'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
  'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
  'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
  'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
  'whitesmoke yellow yellowgreen transparent').split(' '),
);

export function isColorValue(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(s)) return true;
  if (/^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^;{}]*\)$/.test(s)) return true;
  return NAMED.has(s);
}

export const TOKEN = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^()]*\)/gi;

/**
 * css[from, to) を走査して「色が書かれている場所」を返す。
 *   all = false … 値がまるごと色のカスタムプロパティ(--name: #xxx)だけ  → サイト全体の色
 *   all = true  … すべての宣言の中にある色(border: 1px solid #ccc の #ccc など) → そのページだけの色
 * 戻り値: [{ name, label, selector, value, valueStart, valueEnd }]
 */
function scan(css, from, to, all) {
  const out = [];
  const stack = [];
  let seg = from;
  let lastDecl = null; // 直前の宣言が色だった場合のみ入る
  let prevLineEnd = -1; // 直前の宣言がある行の終わり(行末コメントの判定用)

  const decl = (s, e) => {
    const text = css.slice(s, e);
    const lead = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*/.exec(text)[0];
    // 直前の行、または同じ行の末尾にあるコメントを「日本語の名前」として拾う
    let label = null;
    const cre = /\/\*([\s\S]*?)\*\/|\/\/([^\n]*)/g;
    let c;
    while ((c = cre.exec(lead))) {
      const t = (c[1] ?? c[2]).replace(/^\*+/, '').trim();
      if (!t) continue;
      if (s + c.index < prevLineEnd) { if (lastDecl && !lastDecl.label) lastDecl.label = t; } else label = t;
    }
    lastDecl = null;
    const nl = css.indexOf('\n', e);
    prevLineEnd = nl < 0 ? to : nl;
    const m = /^([$\w-]+)\s*:\s*/.exec(text.slice(lead.length));
    if (!m) return;
    const name = m[1];
    if (!stack.length && !(all && name.startsWith('$'))) return;
    const valueStart = s + lead.length + m[0].length;
    const value = css.slice(valueStart, e).trimEnd();
    const push = (start, end) => {
      lastDecl = { name, label, selector: stack.join(' › '), value: css.slice(start, end), valueStart: start, valueEnd: end };
      out.push(lastDecl);
    };
    if (isColorValue(value)) { if (all || name.startsWith('--')) push(valueStart, valueStart + value.length); return; }
    if (!all) return;
    for (const t of value.matchAll(TOKEN)) {
      if (/url\(\s*['"]?[^)]*$/.test(value.slice(0, t.index))) continue;
      push(valueStart + t.index, valueStart + t.index + t[0].length);
    }
  };

  let i = from;
  while (i < to) {
    const c = css[i];
    if (c === '/' && css[i + 1] === '*') { const e = css.indexOf('*/', i + 2); i = e < 0 ? to : e + 2; continue; }
    if (c === '/' && css[i + 1] === '/' && (i === from || /\s/.test(css[i - 1]))) { const e = css.indexOf('\n', i); i = e < 0 ? to : e; continue; }
    if (c === '"' || c === "'") {
      i++;
      while (i < to && css[i] !== c) { if (css[i] === '\\') i++; i++; }
      i++;
      continue;
    }
    if (c === '#' && css[i + 1] === '{') { const e = css.indexOf('}', i); i = e < 0 ? to : e + 1; continue; }
    if (c === '{') {
      stack.push(css.slice(seg, i).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim());
      i++;
      seg = i;
      lastDecl = null;
      prevLineEnd = -1;
      continue;
    }
    if (c === '}') { decl(seg, i); stack.pop(); i++; seg = i; continue; }
    if (c === ';') { decl(seg, i); i++; seg = i; continue; }
    i++;
  }
  if (seg < to) decl(seg, to);
  return out;
}

export const scanCssVars = (css, from = 0, to = css.length) => scan(css, from, to, false);
export const scanCssColors = (css, from = 0, to = css.length) => scan(css, from, to, true);

/** url(...) で参照しているファイルの位置を返す */
export function scanCssUrls(css, from = 0, to = css.length) {
  const out = [];
  const re = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(css)) && m.index < to) {
    const start = m.index + m[0].indexOf(m[2]);
    out.push({ spec: m[2], start, end: start + m[2].length });
  }
  return out;
}

/** 色の書き方を問わず比べられる形(r,g,b,a)にする。読み取れない書き方は null */
export function colorKey(value) {
  const s = String(value).trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let hex = m[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join('');
    if (hex.length !== 6 && hex.length !== 8) return null;
    const n = [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2) || 'ff', 16));
    return `${n[0]},${n[1]},${n[2]},${Math.round((n[3] / 255) * 100) / 100}`;
  }
  m = /^rgba?\(([^()]*)\)$/.exec(s);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const ch = (p) => Math.round(p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p));
    const alpha = parts[3] == null ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    const rgb = parts.slice(0, 3).map(ch);
    if (rgb.some(Number.isNaN) || Number.isNaN(alpha)) return null;
    return `${rgb.join(',')},${Math.round(alpha * 100) / 100}`;
  }
  return null;
}
