// くみかえ 編集画面

const API = '/__kumikae/api';
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'style') el.style.cssText = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

const icon = (d, size = 14) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = d;
  return svg;
};
const ICON = {
  grip: '<g fill="currentColor"><circle cx="5.5" cy="3.5" r="1.3"/><circle cx="10.5" cy="3.5" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12.5" r="1.3"/><circle cx="10.5" cy="12.5" r="1.3"/></g>',
  up: '<path d="M3.5 10 8 5.5 12.5 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  down: '<path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  plus: '<path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.5M9.2 7v3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
};

const state = {
  info: null,
  file: null,
  page: null,
  revs: {},
  width: 'pc',
  route: '/',
  dragging: false,
  imageVersion: 0,
  openGroups: new Set(),
  dynamicUrl: {}, // ひな形のページ([slug].astro) → 最後にプレビューで開いた実際の URL
  allowShared: false, // 共通ファイルの鍵。オンにするまで、ほかのページに影響する変更はできない
  inspect: false,
  find: null, // { mode: 'search', q, result } | { mode: 'pick', path }
  dirty: 0,
};
let seq = 0;

// ---------------------------------------------------------------- 通信

async function call(method, path, body) {
  const raw = body instanceof Blob;
  const res = await fetch(API + path, {
    method,
    headers: body ? { 'content-type': raw ? 'application/octet-stream' : 'application/json' } : {},
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || '通信に失敗しました');
    error.status = res.status;
    throw error;
  }
  return data;
}

// 書き込みは必ず 1 件ずつ順番に送る(ファイルの版がずれないように)
let chain = Promise.resolve();
const queue = (fn) => (chain = chain.then(fn, fn));

const EMPTY_PAGE = { file: null, rev: null, groups: [], caution: null, unit: { kind: 'file', path: '' }, images: [], styles: [] };
const pageQuery = () => (state.file ? `&page=${enc(state.file)}` : '');

async function refresh() {
  const page = state.file ? await call('GET', `/page?file=${enc(state.file)}`) : EMPTY_PAGE;
  state.page = page;
  state.revs[page.file] = page.rev;
  for (const f of page.styles) state.revs[f.file] = f.rev;
  if (state.find?.mode === 'search') await runSearch(state.find.q);
  clearMarks('place');
  renderBlocks();
  renderLocal();
  renderShared();
  renderFind();
}

function failed(error) {
  toast(error.status === 409 ? `${error.message}。最新の状態を読み込み直しました。` : error.message);
  return refresh().catch(() => {});
}

// 成功したら true。失敗したら画面を読み込み直して false
function write(path, body, { silent = false } = {}) {
  return queue(async () => {
    try {
      const out = await call('POST', path, { ...body, rev: state.revs[body.file] });
      state.revs[out.file] = out.rev;
      setHistory(out.history);
      if (!silent) await refresh();
      return true;
    } catch (error) {
      await failed(error);
      return false;
    }
  });
}

function travel(direction) {
  return queue(async () => {
    try {
      const out = await call('POST', `/${direction}`, {});
      setHistory(out.history);
      flash(direction === 'undo' ? '元に戻しました' : 'やり直しました');
      state.imageVersion++;
      await refresh();
      reloadPreview();
    } catch (error) {
      await failed(error);
      setHistory((await call('GET', '/info')).history);
    }
  });
}

// 色をドラッグで選んでいる間は「最後の値だけ」を送り続ける。失敗したらそこで止める
function liveSender(send) {
  let next = null;
  let running = null;
  const run = async () => {
    let ok = true;
    while (next !== null && ok) {
      const value = next;
      next = null;
      ok = (await send(value)) !== false;
    }
    next = null;
    running = null;
    return ok;
  };
  return (value) => {
    next = value;
    running ??= run();
    return running;
  };
}

// ---------------------------------------------------------------- 小さな表示

let statusTimer;
function flash(text) {
  $('status').textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { $('status').textContent = ''; }, 2400);
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000);
}

function setHistory(history) {
  state.dirty = history.dirty || 0;
  $('undo').disabled = !history.undo;
  $('redo').disabled = !history.redo;
  $('undo').title = history.undo ? `元に戻す：${history.undo}` : '';
  $('redo').title = history.redo ? `やり直す：${history.redo}` : '';
  $('save').disabled = !state.dirty;
  $('discard').disabled = !state.dirty;
  $('save').replaceChildren(...(state.dirty ? ['保存する', h('span', { class: 'count' }, String(state.dirty))] : ['保存済み']));
  $('save').title = state.dirty ? `まだ保存していない変更が ${state.dirty} ファイルにあります` : '';
}

// ---------------------------------------------------------------- 色

const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });

// var(--name) は、このページで読み込んでいる色の設定から引いて実際の色にする
function resolveColor(value) {
  if (!value) return null;
  const ref = /^var\((--[\w-]+)\)$/.exec(value.trim());
  const color = ref
    ? state.page?.styles.flatMap((f) => f.colors).find((c) => c.kind === 'css' && c.name === ref[1])?.value
    : value;
  return color && CSS.supports('color', color) ? color : null;
}

// 書き方(#hex / rgb() / 色の名前…)が違っても比べられるよう、実際に 1 点塗って読み取る
function pixel(value) {
  const color = resolveColor(value);
  if (!color) return null;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  return [...probe.getImageData(0, 0, 1, 1).data];
}

function toHex(value) {
  const p = pixel(value);
  if (!p) return null;
  if (p[3] === 0) return '#ffffff';
  return `#${p.slice(0, 3).map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

// 半透明の色は、色を選び直しても透け具合を保つ
function withAlpha(hex, alpha) {
  if (alpha >= 1) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${n >> 16} ${(n >> 8) & 255} ${n & 255} / ${alpha})`;
}

function colorField({ label, name, value, fallback, locked, onLive, onDone, onText, onReset, onHover }) {
  const shown = value ?? fallback ?? '';
  const p = pixel(shown);
  const alpha = p && p[3] > 0 ? Math.round((p[3] / 255) * 100) / 100 : 1;
  const fill = h('span');
  const paint = (v) => { fill.style.background = resolveColor(v) || 'transparent'; };
  paint(shown);

  const text = h('input', {
    type: 'text', class: 'code', value: value ?? '', placeholder: fallback ?? '', disabled: locked,
    spellcheck: false, autocomplete: 'off', 'aria-label': `${label}の値`,
  });
  const picker = h('input', { type: 'color', value: toHex(shown) || '#ffffff', disabled: locked, 'aria-label': `${label}を選ぶ` });

  picker.addEventListener('input', () => {
    const v = withAlpha(picker.value, alpha);
    text.value = v;
    paint(v);
    onLive?.(v);
  });
  picker.addEventListener('change', () => onDone(withAlpha(picker.value, alpha)));
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter') text.blur(); });
  text.addEventListener('change', () => {
    const v = text.value.trim();
    if (v === (value ?? '')) return;
    if (!v) { if (onReset) onReset(); else text.value = value ?? ''; return; }
    onText(v);
  });

  const field = h('div', { class: `field${locked ? ' is-locked' : ''}`, title: locked ? '共通の色です。「共通の色も変更できるようにする」をオンにすると変更できます' : null },
    h('label', { class: 'chip' }, fill, picker),
    h('div', { class: 'field-main' },
      h('div', { class: 'field-label' }, label, name && name !== label && h('code', {}, name)),
      h('div', { class: 'field-body' }, text, onReset && !locked && h('button', { type: 'button', class: 'link', onclick: onReset }, '既定に戻す')),
    ),
  );
  if (onHover) {
    field.addEventListener('pointerenter', () => onHover(true));
    field.addEventListener('pointerleave', () => onHover(false));
    field.addEventListener('focusin', () => onHover(true));
  }
  return field;
}

// ---------------------------------------------------------------- 色の項目(CSS・属性・プログラム内の色)

// CSS のプロパティ名を、ふだんの言葉に置き換える
function propName(name) {
  if (name.startsWith('--') || name.startsWith('$')) return name;
  if (name === 'color') return '文字の色';
  if (name.startsWith('background')) return '背景の色';
  if (/^(border|outline|column-rule)/.test(name) || name === 'stroke') return '線の色';
  if (name.includes('shadow')) return '影の色';
  if (name === 'fill') return '塗りの色';
  if (/^(text-decoration|caret|accent)/.test(name)) return '飾りの色';
  return name;
}

function splitTop(selector) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (const ch of selector) {
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

// 入れ子で書かれたセレクタ(SCSS や CSS のネスト)を、1 本のセレクタにつなぐ
function joinSelector(parent, child) {
  if (!parent) return child;
  const wrap = parent.includes(',') ? `:is(${parent})` : parent;
  return splitTop(child).map((c) => (c.includes('&') ? c.replaceAll('&', wrap) : `${wrap} ${c}`)).join(', ');
}

// 「.campaign .badge」のような、その色が指定されている場所
function placeOf(entry) {
  if (entry.kind !== 'css') return null;
  let out = '';
  for (const part of entry.selector.split(' › ')) {
    if (part && !part.startsWith('@')) out = joinSelector(out, part.replace(/:global\(([^()]*)\)/g, '$1'));
  }
  return out || null;
}

function entryLabel(entry) {
  if (entry.kind === 'css') {
    const conditional = entry.selector.split(' › ').some((p) => p.startsWith('@media') || p.startsWith('@supports'));
    return { label: entry.label || propName(entry.name), name: (placeOf(entry) || '') + (conditional ? '（条件つき）' : '') };
  }
  if (entry.kind === 'attr') return { label: entry.attr === 'style' ? '直接指定の色' : entry.attr === 'define:vars' ? 'スタイルに渡している色' : PROP_WORDS[entry.attr] || entry.attr, name: `<${entry.tag}>` };
  // const { bg = '#1f4e79' } = Astro.props のような書き方なら「背景色の初期値」と呼ぶ
  const owner = new RegExp(`([A-Za-z_$][\\w$]*)\\s*[=:]\\s*['"\`]${entry.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`).exec(entry.snippet)?.[1];
  if (owner) return { label: `${PROP_WORDS[owner] || owner}の${entry.snippet.includes('Astro.props') ? '初期値' : '色'}`, name: null };
  return { label: 'プログラム内の色', name: entry.snippet };
}

const isLocked = (items) => !state.allowShared && items.some((it) => it.scope === 'shared');

// items: [{ file, scope, entry }]。同じ値をまとめて書き換える
function entrySender(items) {
  const byFile = new Map();
  for (const it of items) byFile.set(it.file, [...(byFile.get(it.file) || []), it.entry]);
  const batch = `b${++seq}`;
  return async (value, live) => {
    for (const [file, entries] of byFile) {
      const ok = await write('/edit', {
        file, page: state.file, allowShared: state.allowShared, batch,
        coalesce: live ? `${batch}:${file}` : null,
        edits: entries.map((e) => ({ id: e.id, old: e.value, value })),
      }, { silent: true });
      if (!ok) return false;
      for (const e of entries) e.value = value;
    }
    return true;
  };
}

function entryField(items, label, name) {
  const send = entrySender(items);
  const push = liveSender((value) => send(value, true));
  const places = items.map((it) => placeOf(it.entry)).filter(Boolean);
  return colorField({
    label,
    name,
    value: items[0].entry.value,
    locked: isLocked(items),
    onLive: push,
    onDone: async (value) => { if (await push(value)) await queue(refresh); },
    onText: async (value) => { if (await send(value, false)) await queue(refresh); },
    onHover: (on) => (on ? markPlaces(places) : clearMarks('place')),
  });
}

function colorGroups(items) {
  const map = new Map();
  for (const it of items) {
    const p = pixel(it.entry.value);
    const key = p ? p.join(',') : it.entry.value;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(it);
  }
  return [...map.values()];
}

function renderColorGroup(items) {
  const one = items.length === 1;
  const first = entryLabel(items[0].entry);
  const id = `${items[0].file}#${items[0].entry.id}`;
  return h('div', { class: 'color-group' },
    one ? entryField(items, first.label, first.name) : entryField(items, `${items.length} か所で使っている色`, null),
    !one && h('details', {
      class: 'places',
      open: state.openGroups.has(id),
      ontoggle: (e) => (e.target.open ? state.openGroups.add(id) : state.openGroups.delete(id)),
    },
      h('summary', {}, '場所ごとに別の色にする'),
      h('div', { class: 'places-list' }, items.map((it) => {
        const l = entryLabel(it.entry);
        return entryField([it], l.label, l.name);
      })),
    ),
  );
}

function roleOf(file, scope) {
  if (/\.(md|mdx)$/.test(file)) return '記事などのコンテンツ';
  if (/\.(ts|js|mjs|json)$/.test(file)) return scope === 'content' ? 'コンテンツのデータ' : scope === 'page' ? 'このページのデータ' : '共通のデータ';
  if (file === state.file) return currentEntry()?.kind === 'layout' ? '共通レイアウト' : 'このページ';
  if (!file.endsWith('.astro')) return scope === 'page' ? 'このページの CSS' : '共通の CSS';
  if (file.includes('/layouts/')) return '共通レイアウト';
  return file.startsWith('src/pages/') ? (scope === 'page' ? 'このページ' : 'ほかのページ') : '部品';
}

const shortPath = (file) => file.split('/').slice(-2).join('/');

// ファイルごとに「どこまで影響するか」を見出しに出して並べる
function renderFileGroups(items, { grouped = false, extra = () => null } = {}) {
  const byFile = new Map();
  for (const it of items) byFile.set(it.file, [...(byFile.get(it.file) || []), it]);
  return [...byFile].map(([file, list]) => {
    const { scope, usedBy } = list[0];
    const others = usedBy ? usedBy.pages.filter((p) => p !== state.route) : [];
    return h('section', { class: 'file-group' },
      h('h3', { class: 'file-head' },
        roleOf(file, scope),
        h('code', {}, shortPath(file)),
        h('span', { class: `badge badge-${scope}` }, scope === 'page' ? 'このページだけ' : scope === 'content' ? 'このコンテンツだけ' : '共通'),
        scope === 'shared' && usedBy && usedBy.count > 0 && h('span', { class: 'used' },
          `${usedBy.count} ページで使用${others.length ? `（${others.slice(0, 4).join('、')}${usedBy.count > 5 ? ' ほか' : ''}）` : ''}`),
      ),
      h('div', { class: 'colors' },
        (grouped ? colorGroups(list.filter((it) => it.entry)) : list.filter((it) => it.entry).map((it) => [it])).map(renderColorGroup),
        list.filter((it) => it.text).map((it) => h('div', { class: 'color-group' }, textField(it))),
        list.filter((it) => it.cls).map((it) => h('div', { class: 'color-group' }, classField(it))),
        extra(file),
      ),
    );
  });
}

// ---------------------------------------------------------------- クラス

function sendClass(it, value) {
  return write('/edit', {
    file: it.file, page: state.file, allowShared: state.allowShared,
    edits: [{ id: it.cls.id, old: it.cls.value, value }],
  });
}

function classField(it) {
  const locked = isLocked([it]);
  const input = h('input', { type: 'text', class: 'code wide', value: it.cls.value, disabled: locked, spellcheck: false, autocomplete: 'off', 'aria-label': 'クラス' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  input.addEventListener('change', () => { if (input.value.trim() !== it.cls.value) sendClass(it, input.value); });
  return h('div', { class: `field field-plain${locked ? ' is-locked' : ''}` },
    h('div', { class: 'field-label' }, 'クラス', h('code', {}, `<${it.cls.tag}>`)),
    h('div', { class: 'field-body' }, input),
  );
}

// 文章。入力欄から離れたとき(または ⌘/Ctrl + Enter)に書き換える
function textField(it) {
  const locked = isLocked([it]);
  const t = it.text;
  const where = /\.(md|mdx)$/.test(it.file) ? (t.kind === 'text' ? '本文' : '記事の設定')
    : /\.(ts|js|mjs|json)$/.test(it.file) ? 'データとして書かれた文字'
      : t.kind === 'text' ? `<${t.tag}>` : t.kind === 'ptext' ? `<${t.tag}> の ${t.attr}` : 'プログラム内の文字';
  const input = h('textarea', { rows: Math.min(5, Math.max(1, Math.ceil(t.value.length / 24))), value: t.value, disabled: locked, 'aria-label': '文章' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) input.blur(); });
  input.addEventListener('change', () => {
    const value = input.value.trim();
    if (!value) { input.value = t.value; return; }
    if (value !== t.value) write('/edit', { file: it.file, page: state.file, allowShared: state.allowShared, edits: [{ id: t.id, old: t.value, value }] });
  });
  return h('div', { class: `field field-plain${locked ? ' is-locked' : ''}`, title: locked ? '共通の部品の文章です。「共通の色も変更できるようにする」をオンにすると変更できます' : null },
    h('div', { class: 'field-label' }, '文章', h('code', {}, where)),
    h('div', { class: 'field-body' }, input),
  );
}

// Tailwind の色クラス(bg-blue-500 / text-[#333] など)
const TW_COLOR = /^((?:[\w-]+:|\[[^\]]+\]:)*)(bg|text|border(?:-[trblxyse])?|ring|outline|fill|stroke|decoration|accent|caret|from|via|to|divide|shadow|placeholder)-(\[(?:#[0-9a-fA-F]{3,8}|rgba?\([^\]]+\))\]|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)|black|white)(\/\d+)?$/;
const TW_LABEL = { bg: '背景の色', text: '文字の色', ring: '線の色', outline: '線の色', divide: '線の色', fill: '塗りの色', stroke: '線の色', decoration: '飾りの色', accent: '飾りの色', caret: '飾りの色', from: 'グラデーションの色', via: 'グラデーションの色', to: 'グラデーションの色', shadow: '影の色', placeholder: '入力例の色' };
const TW_COMPUTED = { bg: 'backgroundColor', text: 'color', border: 'borderTopColor', outline: 'outlineColor', fill: 'fill', stroke: 'stroke', decoration: 'textDecorationColor' };
const TW_VARIANT = { 'hover:': 'カーソルを乗せたとき', 'focus:': '選択中', 'active:': '押している間', 'dark:': 'ダークモード', 'sm:': '画面幅 sm 以上', 'md:': '画面幅 md 以上', 'lg:': '画面幅 lg 以上', 'xl:': '画面幅 xl 以上' };

function twColor(color, doc) {
  if (color.startsWith('[')) return color.slice(1, -1).replaceAll('_', ' ');
  return doc ? getComputedStyle(doc.documentElement).getPropertyValue(`--color-${color}`).trim() || null : null;
}

const twLabel = (variants, prefix) => (TW_LABEL[prefix] || (prefix.startsWith('border') ? '線の色' : prefix))
  + (variants ? `（${variants.split(/(?<=:)/).map((v) => TW_VARIANT[v] || v.slice(0, -1)).join('・')}）` : '');

// items: [{ file, scope, usedBy, cls }]。同じ色クラス(bg-sky-700 など)ごとにまとめた入力欄
function tailwindGroups(items) {
  const groups = new Map();
  for (const it of items) {
    for (const token of new Set(it.cls.value.split(/\s+/).filter(Boolean))) {
      if (TW_COLOR.test(token)) groups.set(token, [...(groups.get(token) || []), it]);
    }
  }
  const doc = previewDoc();
  return [...groups].map(([token, list]) => {
    const [, variants, prefix, color, opacity = ''] = TW_COLOR.exec(token);
    const value = twColor(color, doc);
    const apply = async (picked) => {
      const next = `${variants}${prefix}-[${toHex(picked) || picked}]${opacity}`;
      const batch = `b${++seq}`;
      const byFile = new Map();
      for (const it of list) byFile.set(it.file, [...(byFile.get(it.file) || []), it]);
      for (const [file, entries] of byFile) {
        const ok = await write('/edit', {
          file, page: state.file, allowShared: state.allowShared, batch,
          edits: entries.map((it) => ({ id: it.cls.id, old: it.cls.value, value: it.cls.value.split(/\s+/).filter(Boolean).map((t) => (t === token ? next : t)).join(' ') })),
        }, { silent: true });
        if (!ok) return;
      }
      await queue(refresh);
    };
    return h('div', { class: 'color-group' }, colorField({
      label: twLabel(variants, prefix) + (list.length > 1 ? `　${list.length} か所` : ''),
      name: token,
      value: value && toHex(value),
      locked: isLocked(list),
      onDone: apply,
      onText: apply,
    }));
  });
}

function tailwindFields(it, el) {
  const tokens = it.cls.value.split(/\s+/).filter(Boolean);
  const locked = isLocked([it]);
  return tokens.map((token, index) => {
    const m = TW_COLOR.exec(token);
    if (!m) return null;
    const [, variants, prefix, color, opacity = ''] = m;
    let value = null;
    if (color.startsWith('[')) value = color.slice(1, -1).replaceAll('_', ' ');
    else {
      const fromTheme = getComputedStyle(el.ownerDocument.documentElement).getPropertyValue(`--color-${color}`).trim();
      const prop = TW_COMPUTED[prefix.replace(/-[trblxyse]$/, '')];
      value = fromTheme || (!variants && prop ? getComputedStyle(el)[prop] : null);
    }
    const when = variants ? `（${variants.split(/(?<=:)/).map((v) => TW_VARIANT[v] || v.slice(0, -1)).join('・')}）` : '';
    const apply = (picked) => {
      const next = [...tokens];
      next[index] = `${variants}${prefix}-[${toHex(picked) || picked}]${opacity}`;
      return sendClass(it, next.join(' '));
    };
    return colorField({
      label: (TW_LABEL[prefix] || (prefix.startsWith('border') ? '線の色' : prefix)) + when,
      name: token,
      value: value && toHex(value),
      locked,
      onDone: apply,
      onText: apply,
    });
  }).filter(Boolean);
}

// ---------------------------------------------------------------- ページの構成

function renderBlocks() {
  const panel = $('panel-blocks');
  const scroll = panel.scrollTop;
  panel.replaceChildren();
  if (state.page.caution) panel.append(h('p', { class: 'caution' }, state.page.caution));
  if (!state.page.groups.length) {
    if (!state.file) panel.append(h('p', { class: 'empty' }, 'このサイトは、記事などのコンテンツだけでできています（.astro のページがありません）。「プレビューで選ぶ」でページの中の文章をクリックするか、上の検索に文章の一部を入れると、その文章を直せます。'));
    else if (!state.page.caution) panel.append(h('p', { class: 'empty' }, 'このページには、並べ替えられるブロックがありません。色や画像は、となりのタブや「プレビューで選ぶ」から変更できます。'));
    return;
  }
  panel.append(h('p', { class: 'help' }, '左のつまみをドラッグすると、ブロックの順番が変わります。変更はすぐプレビューに反映され、「保存する」を押すまではまとめて取り消せます。'));
  for (const group of state.page.groups) {
    if (group.wrapper) {
      panel.append(h('h2', { class: 'title' }, 'ページ全体の設定'),
        h('div', { class: 'colors page-settings' }, group.wrapper.props.map((prop) => h('div', { class: 'color-group' }, renderProp(group.wrapper, prop)))),
        h('h2', { class: 'title' }, 'ブロックの並び'));
    }
    panel.append(renderGroup(group), h('button', { type: 'button', class: 'add-block', onclick: () => openParts({ id: group.items.at(-1).id, where: 'after' }) }, icon(ICON.plus), 'ブロックを追加'));
  }
  panel.scrollTop = scroll;
}

function renderGroup(group) {
  const list = h('ol', { class: 'sheet' });
  group.items.forEach((item, index) => list.append(renderBlock(group, item, index)));
  if (group.items.length > 1) enableSort(list, (from, to) => move(group, from, to));
  return list;
}

function removeBlock(item, title) {
  return write('/remove-block', { file: state.file, item: item.id }).then((ok) => { if (ok) flash(`「${title}」を削除しました（元に戻せます）`); });
}

function renderBlock(group, item, index, { nested = true } = {}) {
  const title = item.label || (item.slot ? '各ページの中身' : item.hint || item.name) || 'プログラムで出力される部分';
  const sub = item.kind === 'component' ? (item.label || item.hint ? item.name : null) : item.snippet;
  const sortable = group.items.length > 1;
  const colors = item.props.filter((p) => p.type === 'color' && p.editable).map((p) => resolveColor(p.value ?? p.default)).filter(Boolean);
  const stops = colors.map((c, i) => `${c} ${(i / colors.length) * 100}% ${((i + 1) / colors.length) * 100}%`);

  const tools = nested;
  return h('li', { class: 'block' },
    h('div', { class: 'block-head' },
      sortable
        ? h('button', { type: 'button', class: 'icon-btn grip', title: 'ドラッグして移動', 'aria-label': `${title}をドラッグして移動` }, icon(ICON.grip))
        : h('span'),
      tools ? h('span', { class: 'order', 'aria-hidden': 'true' }, String(index + 1)) : h('span'),
      h('div', { class: 'block-name' }, h('strong', {}, title), sub && h('code', {}, sub)),
      colors.length > 0 ? h('span', { class: 'dots', 'aria-hidden': 'true' }, colors.slice(0, 4).map((c) => h('span', { style: `background:${c}` }))) : h('span'),
      h('div', { class: 'block-tools' },
        sortable && tools && h('button', { type: 'button', class: 'icon-btn', disabled: index === 0, 'aria-label': `${title}を上へ`, title: '上へ', onclick: () => move(group, index, index - 1) }, icon(ICON.up)),
        sortable && tools && h('button', { type: 'button', class: 'icon-btn', disabled: index === group.items.length - 1, 'aria-label': `${title}を下へ`, title: '下へ', onclick: () => move(group, index, index + 1) }, icon(ICON.down)),
        tools && h('button', { type: 'button', class: 'icon-btn', 'aria-label': `${title}の下にブロックを追加`, title: 'この下にブロックを追加', onclick: () => openParts({ id: item.id, where: 'after' }) }, icon(ICON.plus)),
        tools && h('button', { type: 'button', class: 'icon-btn is-danger', 'aria-label': `${title}を削除`, title: 'このブロックを削除', onclick: () => removeBlock(item, title) }, icon(ICON.trash)),
      ),
    ),
    item.props.length > 0 && h('div', { class: 'fields' }, item.props.map((prop) => renderProp(item, prop))),
    nested && item.groups.map(renderGroup),
  );
}

const PROP_WORDS = { title: 'タイトル', heading: '見出し', subtitle: 'サブタイトル', description: '説明文', lead: 'リード文', text: '文章', label: 'ラベル', caption: 'キャプション', name: '名前', bg: '背景色', background: '背景色', color: '色', textColor: '文字色', accent: 'アクセントの色', tone: '色のトーン', theme: 'テーマ', variant: '種類' };

function renderProp(item, prop) {
  const label = prop.label || PROP_WORDS[prop.name] || prop.name;
  const base = { file: state.file, item: item.id, prop: prop.name };

  if (!prop.editable) {
    const own = state.page.styles.find((f) => f.file === state.file);
    const meta = own && { file: own.file, scope: own.scope, usedBy: own.usedBy };
    const names = ((prop.code || '').match(/[A-Za-z_$][\w$]*/g) || []).map((n) => n.replace(/\$/g, '\\$'));
    // 色の設定なら式の中の色を、文章の設定なら式の中の文章を出す(選択肢の設定は、決まった値しか使えないので出さない)
    const colors = own && prop.type === 'color' ? own.colors.filter((c) => (c.kind === 'attr' && c.el === item.pos && c.attr === prop.name)
      || (c.kind === 'code' && names.some((n) => new RegExp(`\\b(?:const|let)\\s+${n}\\b`).test(c.snippet || '')))) : [];
    const texts = own && prop.type === 'text' ? own.texts.filter((t) => t.kind === 'str' && t.el === item.pos && t.attr === prop.name) : [];
    if (!colors.length && !texts.length) {
      return h('div', { class: 'field field-plain' },
        h('div', { class: 'field-label' }, label),
        h('p', { class: 'field-note' }, 'プログラムで決まる値のため、ここでは変更できません', prop.code && h('code', {}, `（${prop.code}）`)),
      );
    }
    return h('div', { class: 'field field-plain' },
      h('div', { class: 'field-label' }, label),
      h('p', { class: 'field-note' }, '条件によって変わる値です。使われる値を、それぞれ変更できます。'),
      h('div', { class: 'places-list' },
        colors.map((c) => entryField([{ ...meta, entry: c }], '使われる色', c.kind === 'code' ? c.snippet : null)),
        texts.map((t) => textField({ ...meta, text: t })),
      ),
    );
  }

  const set = (value) => write('/prop', { ...base, value });
  const onReset = prop.set && prop.default != null && !prop.via ? () => set(null) : null;

  if (prop.type === 'enum') {
    const current = prop.value ?? prop.default;
    const control = prop.options.length <= 4
      ? h('div', { class: 'choices', role: 'radiogroup', 'aria-label': label },
        prop.options.map((o) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(o === current), onclick: () => o !== current && set(o) }, o)))
      : h('select', { 'aria-label': label, onchange: (e) => set(e.target.value) },
        prop.options.map((o) => h('option', { value: o, selected: o === current }, o)));
    return h('div', { class: 'field field-plain' }, h('div', { class: 'field-label' }, label), h('div', { class: 'field-body' }, control));
  }

  if (prop.type === 'text') {
    const input = h('textarea', { rows: Math.min(4, Math.max(1, Math.ceil((prop.value || '').length / 22))), value: prop.value || '', 'aria-label': label });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) input.blur(); });
    input.addEventListener('change', () => {
      const value = input.value.replace(/\s*\n+\s*/g, ' ').trim();
      if (!value) { input.value = prop.value || ''; return; }
      if (value !== prop.value) set(value);
    });
    return h('div', { class: 'field field-plain' }, h('div', { class: 'field-label' }, label), h('div', { class: 'field-body' }, input));
  }

  const coalesce = `prop:${++seq}`;
  const push = liveSender((value) => write('/prop', { ...base, value, coalesce }, { silent: true }));
  return colorField({
    label,
    name: prop.via ? `このページの設定値 ${prop.via}` : null,
    value: prop.value,
    fallback: prop.default,
    onLive: push,
    onDone: async (value) => { if (await push(value)) await queue(refresh); },
    onText: set,
    onReset,
  });
}

function move(group, from, to) {
  const order = group.items.map((i) => i.id);
  order.splice(to, 0, order.splice(from, 1)[0]);
  return write('/reorder', { file: state.file, group: group.id, order });
}

function enableSort(list, onMove) {
  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    const block = grip?.closest('.block');
    if (!block || block.parentElement !== list || e.button !== 0) return;
    e.preventDefault();

    const blocks = [...list.children];
    const from = blocks.indexOf(block);
    const rects = blocks.map((el) => el.getBoundingClientRect());
    const gap = rects.length > 1 ? rects[1].top - rects[0].bottom : 0;
    const size = rects[from].height;
    const startY = e.clientY;
    let to = from;

    grip.setPointerCapture(e.pointerId);
    list.classList.add('is-sorting');
    block.classList.add('is-lifted');
    document.body.classList.add('is-dragging');
    state.dragging = true;

    const onPointerMove = (ev) => {
      const dy = ev.clientY - startY;
      block.style.transform = `translateY(${dy}px)`;
      const top = rects[from].top + dy;
      const bottom = top + size;
      to = from;
      blocks.forEach((el, k) => {
        const mid = rects[k].top + rects[k].height / 2;
        if (k > from && bottom > mid) to = Math.max(to, k);
        if (k < from && top < mid) to = Math.min(to, k);
      });
      blocks.forEach((el, k) => {
        if (k === from) return;
        const shift = k > from && k <= to ? -(size + gap) : k < from && k >= to ? size + gap : 0;
        el.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    };

    const finish = (ev) => {
      grip.removeEventListener('pointermove', onPointerMove);
      grip.removeEventListener('pointerup', finish);
      grip.removeEventListener('pointercancel', finish);
      document.body.classList.remove('is-dragging');
      state.dragging = false;
      block.classList.remove('is-lifted');
      if (ev.type === 'pointerup' && to !== from) {
        const offset = to > from ? rects[to].bottom - rects[from].bottom : rects[to].top - rects[from].top;
        block.style.transform = `translateY(${offset}px)`;
        onMove(from, to);
      } else {
        blocks.forEach((el) => { el.style.transform = ''; });
        setTimeout(() => list.classList.remove('is-sorting'), 200);
      }
    };

    grip.addEventListener('pointermove', onPointerMove);
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('pointercancel', finish);
  });
}

// ---------------------------------------------------------------- このページの色・画像

// ページの構成タブに出ている色(ブロックに渡している色)は、こちらには重ねて出さない
const pageItems = (scope) => state.page.styles
  .filter((f) => f.scope === scope)
  .flatMap((f) => f.colors.filter((c) => !(c.kind === 'attr' && c.onBlock)).map((entry) => ({ file: f.file, scope: f.scope, usedBy: f.usedBy, entry })));

const ACCEPT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml' };

function renderImage(img) {
  const name = img.spec.split('/').pop();
  const size = h('small');
  const thumb = h('img', {
    class: 'image-thumb', alt: '',
    src: `${API}/image?file=${enc(img.file)}&index=${img.index}&v=${state.revs[img.file]}-${state.imageVersion}`,
  });
  thumb.addEventListener('load', () => { size.textContent = `${thumb.naturalWidth} × ${thumb.naturalHeight}`; });

  const pick = (mode, cls, text, accept) => h('label', { class: cls }, text,
    h('input', {
      type: 'file', accept, 'aria-label': `${name}を${text}`,
      onchange: (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (file) uploadImage(img, file, mode, thumb);
      },
    }));

  return h('li', { class: 'image-row' },
    thumb,
    h('div', { class: 'image-name' }, h('code', { title: img.spec }, name), size),
    h('div', { class: 'image-actions' },
      pick('overwrite', `btn file-btn${!img.inUnit && !state.allowShared ? ' is-off' : ''}`, '上書きする', ACCEPT[img.ext] || 'image/*'),
      pick('copy', 'file-link', '別名で差し替える', Object.values(ACCEPT).join(',')),
    ),
    !img.inUnit && h('p', { class: 'image-warn' }, 'このページのフォルダの外にある画像です。上書きするとほかのページの画像も変わるため、「共通の色も変更できるようにする」をオンにしたときだけ上書きできます。このページだけ変えたいときは「別名で差し替える」を使ってください。'),
  );
}

function imageSize(file) {
  return new Promise((resolve) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    const done = (value) => { URL.revokeObjectURL(url); resolve(value); };
    image.onload = () => done([image.naturalWidth, image.naturalHeight]);
    image.onerror = () => done(null);
    image.src = url;
  });
}

async function uploadImage(img, file, mode, thumb) {
  if (file.size > 15 * 1024 * 1024) { toast('ファイルが大きすぎます（15MB まで）'); return; }
  const before = thumb.naturalWidth ? [thumb.naturalWidth, thumb.naturalHeight] : null;
  const after = await imageSize(file);
  await queue(async () => {
    try {
      const query = `mode=${mode}&file=${enc(img.file)}&rev=${state.revs[img.file]}&index=${img.index}&name=${enc(file.name)}${pageQuery()}&shared=${state.allowShared ? 1 : 0}`;
      const out = await call('POST', `/image?${query}`, file);
      state.revs[out.file] = out.rev;
      setHistory(out.history);
      flash(mode === 'overwrite' ? '上書きしました' : '差し替えました');
      state.imageVersion++;
      await refresh();
      reloadPreview();
      if (before && after && Math.abs(before[0] / before[1] - after[0] / after[1]) > 0.02) {
        toast(`縦横の比率が元の画像と違います（元 ${before[0]}×${before[1]}、新 ${after[0]}×${after[1]}）。表示が崩れていないか、プレビューで確認してください。`);
      }
    } catch (error) {
      await failed(error);
    }
  });
}

function renderLocal() {
  const panel = $('panel-local');
  const scroll = panel.scrollTop;
  panel.replaceChildren();
  const { unit, images } = state.page;
  const items = pageItems('page');
  const layout = currentEntry()?.kind === 'layout';

  const tailwind = tailwindGroups(state.page.styles.filter((f) => f.scope === 'page').flatMap((f) => f.classes.map((cls) => ({ file: f.file, scope: f.scope, usedBy: f.usedBy, cls }))));

  if (!images.length && !items.length && !tailwind.length) {
    panel.append(h('p', { class: 'empty' }, layout
      ? 'このレイアウトの中に直接書かれている色や画像はありません。'
      : 'このページの中に直接書かれている色や画像はありません。ブロックの色は「ページの構成」、部品やサイト全体の色は「共通の色」から変更できます。'));
    return;
  }
  panel.append(h('p', { class: 'help' }, layout
    ? 'ここでの変更は、このレイアウトを使っているすべてのページに反映されます。'
    : unit.kind === 'folder'
      ? h('span', {}, 'ここでの変更は ', h('code', {}, unit.path), ' フォルダの中だけに反映されます。以前の版やほかのページは変わりません。')
      : 'ここでの変更は、このページのファイルの中だけに反映されます。ほかのページは変わりません。'));

  if (images.length) {
    panel.append(h('h2', { class: 'title' }, '画像'), h('ul', { class: 'images' }, images.map(renderImage)));
  }
  if (items.length) {
    panel.append(
      h('h2', { class: 'title' }, '色'),
      h('p', { class: 'note' }, '同じ色はまとめて変えられます。色にカーソルを合わせると、プレビューの中でその色が使われている場所が黄色で示されます。'),
      h('div', { class: 'colors' }, colorGroups(items).map(renderColorGroup)),
    );
  }
  if (tailwind.length) {
    panel.append(
      h('h2', { class: 'title' }, 'クラスで指定されている色'),
      h('p', { class: 'note' }, 'Tailwind のクラス（bg-sky-700 など）で付けられている色です。同じクラスはまとめて変わります。場所を確かめたいときは「プレビューで選ぶ」を使ってください。'),
      h('div', { class: 'colors' }, tailwind),
    );
  }
  panel.scrollTop = scroll;
}

// ---------------------------------------------------------------- 共通の色

function lockSwitch() {
  return h('label', { class: 'lock' },
    h('input', {
      type: 'checkbox', checked: state.allowShared,
      onchange: (e) => { state.allowShared = e.target.checked; renderShared(); renderFind(); renderLocal(); },
    }),
    h('span', { class: 'switch', 'aria-hidden': 'true' }),
    h('div', {}, h('strong', {}, '共通の色も変更できるようにする'),
      h('small', {}, '部品やサイト全体の色・文章は、ほかのページでも使われています。オンにするまで、このページ以外に影響する変更はできません。')),
  );
}

function renderShared() {
  const panel = $('panel-shared');
  const scroll = panel.scrollTop;
  panel.replaceChildren();
  const items = pageItems('shared');
  if (!items.length) {
    panel.append(h('p', { class: 'empty' }, 'このページが使っている部品や共通の CSS に、変更できる色は見つかりませんでした。'));
    return;
  }
  panel.append(lockSwitch(), ...renderFileGroups(items, { grouped: true }));
  panel.scrollTop = scroll;
}

// ---------------------------------------------------------------- 探す(検索 / プレビューで選ぶ)

function showFind(on) {
  $('panel-find').hidden = !on;
  $('tabs').classList.toggle('is-away', on);
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    $(tab.getAttribute('aria-controls')).hidden = on || tab.getAttribute('aria-selected') !== 'true';
  }
}

function closeFind() {
  state.find = null;
  $('search').value = '';
  clearMarks('pick');
  renderFind();
}

async function runSearch(q) {
  const result = await call('GET', `/search?q=${enc(q)}${pageQuery()}`);
  for (const g of result.groups) state.revs[g.file] = g.rev;
  state.find = { mode: 'search', q, result };
}

function findHead(title) {
  return h('div', { class: 'find-head' }, h('h2', {}, title), h('button', { type: 'button', class: 'link', onclick: closeFind }, '閉じる'));
}

function renderFind() {
  const panel = $('panel-find');
  const find = state.find;
  showFind(!!find);
  panel.replaceChildren();
  if (!find) return;
  if (find.mode === 'search') return renderSearch(panel, find);
  return renderPick(panel, find);
}

function renderSearch(panel, { q, result }) {
  panel.append(findHead(`「${q}」で見つかったもの ${result.total} 件${result.truncated ? '以上' : ''}`));
  if (!result.total) {
    panel.append(h('p', { class: 'empty' }, '見つかりませんでした。ページに出ている文章の一部、色コード（#d9902f や rgb(217, 144, 47)）、クラス名、「背景」などの言葉で探せます。「プレビューで選ぶ」から、ページの中の部品を直接選ぶこともできます。'));
    return;
  }
  const items = result.groups.flatMap((g) => [
    ...g.colors.map((entry) => ({ file: g.file, scope: g.scope, usedBy: g.usedBy, entry })),
    ...g.texts.map((text) => ({ file: g.file, scope: g.scope, usedBy: g.usedBy, text })),
    ...g.classes.map((cls) => ({ file: g.file, scope: g.scope, usedBy: g.usedBy, cls })),
  ]);
  if (items.some((it) => it.scope === 'shared')) panel.append(lockSwitch());
  panel.append(...renderFileGroups(items));
}

// ---- プレビュー側のスタイルから「この部品にはどのファイルのどの色が効いているか」を引く

const normSelector = (s) => s
  .replace(/\[data-astro-cid-[^\]]+\]/g, '')
  .replace(/:where\(\.astro-[\w-]+\)/g, '')
  .replace(/(^|[^:]):(before|after|first-line|first-letter)\b/g, '$1::$2')
  .replace(/\s*([>+~,])\s*/g, '$1')
  .replace(/\s+/g, ' ')
  .trim();

const samePath = (p) => (/^[a-z]:\//i.test(p) ? p.toLowerCase() : p);

function collectRules(doc) {
  const byAbs = new Map(state.page.styles.map((f) => [samePath(f.abs), f.file]));
  const out = [];
  const walk = (rules, parent, file) => {
    for (const rule of rules) {
      if (typeof rule.selectorText === 'string') {
        const selector = joinSelector(parent, rule.selectorText);
        out.push({ file, selector, key: normSelector(selector), vars: [...rule.style.cssText.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]) });
        if (rule.cssRules?.length) walk(rule.cssRules, selector, file);
      } else if (rule.cssRules) walk(rule.cssRules, parent, file);
    }
  };
  for (const sheet of doc.styleSheets) {
    const id = sheet.ownerNode?.dataset?.viteDevId;
    const file = id && byAbs.get(samePath(decodeURI(id.split('?')[0])));
    if (!file) continue;
    try { walk(sheet.cssRules, '', file); } catch { /* 読めないスタイルシート */ }
  }
  return out;
}

// 部品(.astro)ごとに付く目印(data-astro-cid-…)から、その要素を出力しているファイルを引く
function cidFiles(doc) {
  const byAbs = new Map(state.page.styles.map((f) => [samePath(f.abs), f.file]));
  const map = new Map();
  for (const style of doc.querySelectorAll('style[data-vite-dev-id]')) {
    const file = byAbs.get(samePath(decodeURI(style.dataset.viteDevId.split('?')[0])));
    const cid = /data-astro-cid-([a-z0-9]+)/i.exec(style.textContent)?.[1];
    if (file?.endsWith('.astro') && cid) map.set(cid, file);
  }
  return map;
}

const cidOf = (el) => [...el.attributes].find((a) => a.name.startsWith('data-astro-cid-'))?.name.slice('data-astro-cid-'.length);

function findBlock(el, cids) {
  const all = [];
  (function collect(groups) { for (const g of groups) for (const item of g.items) { all.push(item); collect(item.groups); } })(state.page.groups);
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const cid = cidOf(node);
    const file = cid && cids.get(cid);
    const items = file ? all.filter((i) => i.file === file) : [];
    if (!items.length) continue;
    const attr = `[data-astro-cid-${cid}]`;
    const roots = [...el.ownerDocument.querySelectorAll(attr)].filter((n) => !n.parentElement?.closest(attr));
    const index = roots.findIndex((r) => r.contains(el));
    return items[index] || items[0];
  }
  return null;
}

function findClassEntry(el, cids) {
  const own = [...el.classList].sort().join(' ');
  if (!own) return null;
  const file = cids.get(cidOf(el));
  const candidates = state.page.styles
    .filter((f) => f.file.endsWith('.astro') && (!file || f.file === file))
    .flatMap((f) => f.classes
      .filter((c) => c.tag === el.localName && c.value.split(/\s+/).filter(Boolean).sort().join(' ') === own)
      .map((cls) => ({ file: f.file, scope: f.scope, usedBy: f.usedBy, cls })));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && candidates.every((c) => c.file === candidates[0].file)) {
    const same = [...el.ownerDocument.querySelectorAll(el.localName)].filter((n) => [...n.classList].sort().join(' ') === own);
    if (same.length === candidates.length) return candidates[same.indexOf(el)];
  }
  return null;
}

// サイト全体から、画面の文字とぴったり同じ文章を探す(記事の Markdown など、ページが直接読み込んでいないファイル)
async function lookUpTexts(shown, find) {
  const squash = (t) => t.replace(/\s+/g, ' ').trim();
  const items = [];
  for (const text of shown.slice(0, 3)) {
    if (text.length < 2 || text.length > 200) continue;
    try {
      const result = await call('GET', `/search?q=${enc(text)}${pageQuery()}`);
      if (state.find !== find) return [];
      const hits = result.groups.flatMap((g) => g.texts.filter((t) => squash(t.value) === text).map((t) => ({ file: g.file, scope: g.scope, usedBy: g.usedBy, text: t, rev: g.rev })));
      if (hits.length === 1) { state.revs[hits[0].file] = hits[0].rev; items.push(hits[0]); }
    } catch { /* 見つからない扱い */ }
  }
  return items;
}

// 画面に出ている文字から、ソースのどこに書かれた文章かを探す
function findTexts(el, cids) {
  const squash = (t) => t.replace(/\s+/g, ' ').trim();
  const shown = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => squash(n.textContent)).filter(Boolean);
  const own = cids.get(cidOf(el));
  const wrap = (f) => (t) => ({ file: f.file, scope: f.scope, usedBy: f.usedBy, text: t });
  // その部品自身のファイル → このページ → それ以外、の順に絞る
  const narrow = (all) => [all.filter((c) => c.file === own), all.filter((c) => c.scope === 'page'), all].find((list) => list.length) || [];
  const found = [];
  let unclear = false;
  for (const text of shown) {
    const exact = narrow(state.page.styles.flatMap((f) => f.texts.filter((t) => squash(t.value) === text).map(wrap(f))));
    if (exact.length === 1) { found.push(exact[0]); continue; }
    if (exact.length > 1) { unclear = true; continue; }
    // そのままの形では見つからない = プログラムの値と文字が混ざっている(「{price} 円」など)。
    // 画面の文字の一部になっている文字を、同じタグに書かれた文字 → データとして書かれた文字列 の順に探す
    const parts = narrow(state.page.styles.flatMap((f) => f.texts
      .filter((t) => squash(t.value).length >= 2 && text.includes(squash(t.value)) && (t.kind !== 'text' || t.tag === el.localName))
      .map(wrap(f))));
    const unique = parts.filter((p) => parts.filter((o) => o.text.value === p.text.value).length === 1);
    if (unique.length && unique.length <= 4) found.push(...unique); else unclear = true;
  }
  return { found: [...new Set(found)], unclear: unclear && !found.length, shown };
}

const nameOf = (el) => el.localName + (el.id ? `#${el.id}` : el.classList.length ? `.${el.classList[0]}` : '');

function pathOf(el) {
  const parts = [];
  for (let node = el; node && node.parentElement; node = node.parentElement) {
    parts.unshift([...node.parentElement.children].indexOf(node));
  }
  return parts;
}

function elementAt(path) {
  let node = previewDoc()?.documentElement;
  for (const index of path || []) node = node?.children[index];
  return node && node.nodeType === 1 ? node : null;
}

function pick(el) {
  state.find = { mode: 'pick', path: pathOf(el) };
  $('search').value = '';
  renderFind();
}

function renderPick(panel, find) {
  const el = elementAt(find.path);
  if (!el || !el.isConnected || el === el.ownerDocument.documentElement) {
    panel.append(findHead('選んだ部分'), h('p', { class: 'empty' }, 'ページが更新されて、選んだ部分が見つからなくなりました。もう一度プレビューの中をクリックしてください。'));
    return;
  }
  const doc = el.ownerDocument;
  markElement(el, 'pick');
  panel.append(findHead(`選んだ部分：${nameOf(el)}`));

  // 外側へたどれるように、親をならべる
  const chain = [];
  for (let node = el; node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) chain.unshift(node);
  panel.append(h('div', { class: 'crumbs', 'aria-label': '外側の部分へ' }, chain.slice(-5).flatMap((node, i) => [
    i > 0 && h('i', { 'aria-hidden': 'true' }, '›'),
    h('button', { type: 'button', 'aria-current': String(node === el), onclick: () => pick(node), onpointerenter: () => markElement(node, 'place'), onpointerleave: () => clearMarks('place') }, nameOf(node)),
  ])));

  const rules = collectRules(doc);
  const cids = cidFiles(doc);
  const index = new Map();
  for (const f of state.page.styles) {
    for (const entry of f.colors) {
      if (entry.kind !== 'css') continue;
      const key = `${f.file}\n${normSelector(placeOf(entry) || '')}`;
      index.set(key, [...(index.get(key) || []), { file: f.file, scope: f.scope, usedBy: f.usedBy, entry }]);
    }
  }
  const variables = new Map();
  for (const list of index.values()) for (const it of list) {
    if (it.entry.name.startsWith('--')) variables.set(it.entry.name, [...(variables.get(it.entry.name) || []), it]);
  }
  const seen = new Set();
  const itemsFor = (node) => {
    const out = [];
    for (const rule of rules) {
      let hit = false;
      try { hit = node.matches(rule.selector); } catch { /* 特殊なセレクタ */ }
      if (!hit) continue;
      // このスタイル自身に書かれた色と、参照している色の変数(var(--x))の定義元
      const direct = index.get(`${rule.file}\n${rule.key}`) || [];
      const viaVars = rule.vars.flatMap((name) => variables.get(name) || []);
      for (const it of [...direct, ...viaVars]) {
        if (!seen.has(it.entry)) { seen.add(it.entry); out.push(it); }
      }
    }
    return out;
  };

  const own = itemsFor(el);
  const outer = [];
  for (let node = el.parentElement; node && node !== doc.documentElement && outer.length < 4; node = node.parentElement) {
    const items = itemsFor(node);
    if (items.length) outer.push({ node, items });
  }
  const block = findBlock(el, cids);
  const texts = findTexts(el, cids);
  const cls = findClassEntry(el, cids);
  const tailwind = cls ? tailwindFields(cls, el) : [];

  if ([...own, ...outer.flatMap((o) => o.items), ...texts.found].some((it) => it.scope === 'shared') || (cls && cls.scope === 'shared')) panel.append(lockSwitch());

  if (texts.found.length) {
    panel.append(h('h3', { class: 'title' }, 'この部分の文章'), ...renderFileGroups(texts.found));
  } else if (texts.shown.length) {
    const slot = h('div', {}, h('p', { class: 'note' }, 'この文章が書かれている場所を探しています…'));
    panel.append(h('h3', { class: 'title' }, 'この部分の文章'), slot);
    lookUpTexts(texts.shown, find).then((items) => {
      if (state.find !== find) return;
      slot.replaceChildren(...(items.length
        ? renderFileGroups(items)
        : [h('p', { class: 'note' }, 'この文章は、プログラムで組み立てられているか、同じ文章が何か所にもあるため、ここからは特定できませんでした。上の検索に文章の一部を入れて探してください。')]));
    });
  }

  if (block && block.props.length) {
    panel.append(h('h3', { class: 'title' }, 'この部分が入っているブロック'),
      h('div', { class: 'block-link' }, h('ol', { class: 'sheet' }, renderBlock({ items: [block] }, block, 0, { nested: false }))));
  }
  if (tailwind.length) {
    panel.append(h('h3', { class: 'title' }, 'この部分の色'),
      h('section', { class: 'file-group' }, h('div', { class: 'colors' }, tailwind.map((f) => h('div', { class: 'color-group' }, f)))));
  }
  if (own.length) {
    panel.append(!tailwind.length && h('h3', { class: 'title' }, 'この部分の色') || '', ...renderFileGroups(own));
  }
  for (const { node, items } of outer) {
    panel.append(h('h3', { class: 'title' }, `外側の部分（${nameOf(node)}）の色`), ...renderFileGroups(items));
  }
  if (!own.length && !outer.length && !tailwind.length && !texts.found.length && !texts.shown.length && !(block && block.props.length)) {
    panel.append(h('p', { class: 'empty' }, 'この部分には、ここから変更できる文章や色が見つかりませんでした。上の名前を押して外側の部分を選ぶか、検索を使ってください。'));
  }
  if (cls) {
    panel.append(h('details', { class: 'advanced' }, h('summary', {}, 'くわしい設定（クラスを直接書き換える）'),
      h('div', { class: 'colors' }, h('div', { class: 'color-group' }, classField(cls)))));
  }
}

// ---------------------------------------------------------------- プレビュー上の目印

function previewDoc() {
  try { return $('preview').contentDocument; } catch { return null; }
}

function clearMarks(kind) {
  previewDoc()?.querySelectorAll(kind ? `[data-kumikae-mark="${kind}"]` : '[data-kumikae-mark]').forEach((el) => el.remove());
}

const MARK = {
  place: 'background:rgba(255,212,59,.28);box-shadow:0 0 0 3px #ffd43b,0 0 0 4.5px #15171c;',
  hover: 'box-shadow:0 0 0 2px #15171c,0 0 0 3.5px #fff;',
  pick: 'box-shadow:0 0 0 3px #ffd43b,0 0 0 5px #15171c;',
};

function addMark(el, kind) {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return false;
  const mark = doc.createElement('div');
  mark.dataset.kumikaeMark = kind;
  mark.style.cssText = `position:absolute;z-index:2147483646;pointer-events:none;box-sizing:border-box;left:${r.left + win.scrollX}px;top:${r.top + win.scrollY}px;width:${r.width}px;height:${r.height}px;border-radius:2px;${MARK[kind]}`;
  doc.documentElement.append(mark);
  return true;
}

function markElement(el, kind) {
  clearMarks(kind);
  addMark(el, kind);
}

// 色の項目にカーソルを合わせたとき、その色が指定されている場所をすべて囲む
function markPlaces(selectors) {
  clearMarks('place');
  const doc = previewDoc();
  if (!doc?.body) return;
  const win = doc.defaultView;
  const seen = new Set();
  let first = null;
  for (const selector of selectors) {
    if (/^(:root|html)$/.test(selector)) continue;
    // :hover や ::before が付いていると要素を探せないので、付いたままで見つからなければ外して探す
    for (const candidate of [selector, selector.replace(/::?[\w-]+(\([^()]*\))?/g, '')]) {
      let found;
      try { found = doc.querySelectorAll(candidate); } catch { continue; }
      if (!found.length) continue;
      for (const el of [...found].slice(0, 40)) {
        if (seen.has(el) || el.dataset.kumikaeMark != null) continue;
        seen.add(el);
        if (addMark(el, 'place')) first ??= el;
      }
      break;
    }
  }
  if (first) {
    const r = first.getBoundingClientRect();
    if (r.bottom < 0 || r.top > win.innerHeight) first.scrollIntoView({ block: 'center' });
  }
}

// プレビューで選ぶ: オンの間は、クリックしてもリンク先へ移動せず、その部品を選ぶ
function setInspect(on) {
  state.inspect = on;
  $('inspect').setAttribute('aria-pressed', String(on));
  $('inspect-label').textContent = on ? 'クリックして選択中' : 'プレビューで選ぶ';
  previewDoc()?.documentElement.classList.toggle('kumikae-inspect', on);
  if (!on) clearMarks('hover');
}

function armPreview() {
  const doc = previewDoc();
  if (!doc?.documentElement || doc.kumikaeArmed) return;
  doc.kumikaeArmed = true;
  doc.head?.append(Object.assign(doc.createElement('style'), { textContent: 'html.kumikae-inspect, html.kumikae-inspect * { cursor: crosshair !important; }' }));
  doc.documentElement.classList.toggle('kumikae-inspect', state.inspect);
  const target = (e) => (e.target.nodeType === 1 && e.target !== doc.documentElement && e.target.dataset.kumikaeMark == null && !e.target.closest('astro-dev-toolbar') ? e.target : null);
  doc.addEventListener('mousemove', (e) => {
    if (!state.inspect) return;
    const el = target(e);
    if (el) markElement(el, 'hover'); else clearMarks('hover');
  }, true);
  doc.addEventListener('mouseleave', () => clearMarks('hover'));
  doc.addEventListener('click', (e) => {
    if (!state.inspect) return;
    const el = target(e);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    clearMarks('hover');
    pick(el);
  }, true);
}

// ---------------------------------------------------------------- プレビュー

function currentEntry() {
  return state.info.files.find((f) => f.file === state.file);
}

function updatePreview() {
  const { preview } = state.info;
  const entry = currentEntry();
  const frame = $('frame');
  const notice = $('notice');
  const known = entry.route || state.dynamicUrl[entry.file];
  if (known) state.route = known;

  $('route').replaceChildren(...(known
    ? [h('b', {}, known), entry.pattern ? '　（1 つのファイルが複数のページになるひな形です。直すと、同じ形のページすべてに反映されます）' : '']
    : entry.kind === 'layout'
      ? ['共通レイアウトを編集中。プレビューは ', h('b', {}, state.route), ' を表示しています']
      : ['複数のページになるひな形です。プレビューの中でリンクをたどって実際のページを開くと、そのページを見ながら直せます（いまは ', h('b', {}, state.route), ' を表示）']));

  if (preview.status !== 'ready') {
    frame.hidden = true;
    notice.hidden = false;
    notice.textContent = preview.status === 'starting' ? 'プレビューを準備しています…' : preview.message;
    $('open').removeAttribute('href');
    return;
  }
  // 中継できているときは編集画面と同じアドレスで読み込む(プレビューの中の部品を選べる)
  const src = preview.proxied ? state.route : preview.url + state.route;
  notice.hidden = true;
  frame.hidden = false;
  if ($('preview').dataset.src !== src) {
    $('preview').dataset.src = src;
    $('preview').src = src;
  }
  $('open').href = preview.url + state.route;
  layoutFrame();
}

function reloadPreview() {
  try { $('preview').contentWindow.location.reload(); } catch { $('preview').src = $('preview').dataset.src; }
}

// プレビューの中でリンクをたどったら、編集するページもそれに合わせる
function onPreviewLoad() {
  armPreview();
  const doc = previewDoc();
  if (!doc) return;
  const here = doc.location.pathname.replace(/\/$/, '') || '/';
  // URL が決まっているページ → ひな形([slug].astro)の順に、いま表示しているページのファイルを探す
  const entry = state.info.files.find((f) => f.route && (f.route.replace(/\/$/, '') || '/') === here)
    || state.info.files.filter((f) => f.pattern).sort((a, b) => b.pattern.length - a.pattern.length).find((f) => new RegExp(f.pattern).test(here));
  if (entry?.pattern) state.dynamicUrl[entry.file] = doc.location.pathname;
  if (entry && entry.file !== state.file) {
    $('preview').dataset.src = entry.route || doc.location.pathname;
    $('file').value = entry.file ?? '';
    selectFile(entry.file);
  } else {
    if (state.find?.mode === 'pick') renderFind();
    if (state.page) renderLocal();
  }
}

// パソコン表示は 1280px 幅で描いてから、画面に収まるように縮める
function layoutFrame() {
  const viewport = $('viewport');
  const iframe = $('preview');
  const frame = $('frame');
  const availW = viewport.clientWidth - 32;
  const availH = viewport.clientHeight - 16;
  if (availW <= 0 || availH <= 0) return;
  let width;
  let height;
  let scale = 1;
  if (state.width === 'sp') {
    width = Math.min(390, availW);
    height = Math.min(844, availH - 24);
  } else {
    width = Math.max(availW, 1280);
    scale = availW / width;
    height = availH / scale;
  }
  iframe.style.width = `${width}px`;
  iframe.style.height = `${height}px`;
  iframe.style.transform = scale === 1 ? '' : `scale(${scale})`;
  frame.style.width = `${width * scale}px`;
  frame.style.height = `${height * scale}px`;
  frame.classList.toggle('is-phone', state.width === 'sp');
}

async function watchPreview() {
  while (state.info.preview.status === 'starting') {
    await new Promise((r) => setTimeout(r, 800));
    try {
      state.info.preview = (await call('GET', '/info')).preview;
    } catch { /* サーバーの起動待ち */ }
    updatePreview();
  }
}

// ---------------------------------------------------------------- ブロックを追加

let partsAt = null;
let partsAll = [];

async function openParts(at) {
  partsAt = at;
  try {
    partsAll = (await call('GET', '/parts')).parts;
  } catch (error) {
    toast(error.message);
    return;
  }
  $('parts-filter').value = '';
  renderParts();
  $('parts').showModal();
}

function addBlock(source, name) {
  $('parts').close();
  return write('/add-block', { file: state.file, at: partsAt, source }).then((ok) => { if (ok) flash(`「${name}」を追加しました`); });
}

function renderParts() {
  const needle = $('parts-filter').value.trim().toLowerCase();
  const list = partsAll.filter((p) => !needle || [p.name, ...p.usedIn, ...p.usages.map((u) => u.label || '')].join(' ').toLowerCase().includes(needle));
  if (!list.length) {
    $('parts-list').replaceChildren(h('p', { class: 'empty' }, partsAll.length ? '当てはまる部品がありません。' : 'このサイトには、ブロックとして置ける部品（src/components などの .astro）が見つかりませんでした。'));
    return;
  }
  $('parts-list').replaceChildren(...list.map((part) => {
    // 見出しコメントとページが同じ使用例は 1 つにまとめる
    const usages = [...new Map(part.usages.map((u) => [`${u.where}\n${u.label}`, u])).values()].slice(0, 6);
    const blank = part.required.length === 0;
    return h('section', { class: 'part' },
      h('h3', {}, part.name,
        h('small', {}, part.usedIn.length ? `使われているページ：${part.usedIn.slice(0, 4).join('、')}${part.usedIn.length > 4 ? ' ほか' : ''}` : 'まだどのページでも使われていません')),
      h('div', { class: 'part-options' },
        usages.map((u) => h('button', { type: 'button', class: 'btn', onclick: () => addBlock({ page: u.page, id: u.id }, u.label || part.name) },
          `${u.where} ${u.label ? `の「${u.label}」` : 'のもの'}と同じ形で置く`)),
        blank && h('button', { type: 'button', class: 'btn', onclick: () => addBlock({ component: part.component }, part.name) }, '初期状態で置く'),
      ),
      !usages.length && !blank && h('p', { class: 'part-note' }, `この部品は必須の設定（${part.required.join('、')}）があり、そのまま持ってこられる使用例もないため、ここからは置けません。コーダーに依頼してください。`),
    );
  }));
}

// ---------------------------------------------------------------- 複製

let dupInfo = null;

function dupPath() {
  const name = $('dup-name').value.trim();
  $('dup-path').textContent = `${dupInfo.parent}/${name}${dupInfo.kind === 'folder' ? '/' : '.astro'}`;
}

async function openDuplicate() {
  try {
    dupInfo = await call('GET', `/duplicate?file=${enc(state.file)}`);
  } catch (error) {
    toast(error.message);
    return;
  }
  $('dup-what').replaceChildren(...(dupInfo.kind === 'folder'
    ? [h('code', {}, dupInfo.from), ' フォルダを、中の CSS や画像ごとコピーします。元の版は変わりません。']
    : [h('code', {}, dupInfo.from), ' をコピーします。元のページは変わりません。']));
  $('dup-name').value = dupInfo.suggestion;
  $('dup-error').hidden = true;
  dupPath();
  $('dup').showModal();
  $('dup-name').select();
}

async function submitDuplicate(e) {
  e.preventDefault();
  try {
    const out = await call('POST', '/duplicate', { file: state.file, name: $('dup-name').value });
    $('dup').close();
    setHistory(out.history);
    state.info.files = (await call('GET', '/info')).files;
    fillFiles();
    $('file').value = out.file;
    await selectFile(out.file);
    flash('新しい版を作りました');
  } catch (error) {
    $('dup-error').textContent = error.message;
    $('dup-error').hidden = false;
  }
}

// ---------------------------------------------------------------- 保存 / 保存前に戻す

let reviewMode = 'save';
let reviewMemo = '';

async function copyMemo() {
  try {
    await navigator.clipboard.writeText(reviewMemo);
    $('review-copy').textContent = 'コピーしました';
  } catch {
    // クリップボードが使えないブラウザでは、選んでコピーできるように出す
    window.prompt('このメモをコピーしてください', reviewMemo);
  }
}

async function openReview(mode) {
  reviewMode = mode;
  let changes;
  try {
    changes = (await call('GET', '/changes')).changes;
  } catch (error) {
    toast(error.message);
    return;
  }
  const saving = mode === 'save';
  $('review-title').textContent = saving ? '保存する内容の確認' : '保存前の状態に戻す';
  $('review-lead').textContent = saving
    ? '次のファイルの変更を確定します。保存したあとは「保存前に戻す」では取り消せません。'
    : '次のファイルを、最後に保存したときの状態に戻します。';
  $('review-go').textContent = saving ? '保存する' : '保存前に戻す';
  const STATUS = { changed: '変更', added: '追加', removed: '削除' };
  $('review-list').replaceChildren(...changes.map((c) => h('li', {},
    h('span', { class: 'kind' }, STATUS[c.status]),
    h('code', {}, c.file),
    c.usedBy && c.usedBy.count > 1 && h('small', {}, `${c.usedBy.count} ページで使われているファイルです（${c.usedBy.pages.slice(0, 5).join('、')}${c.usedBy.count > 5 ? ' ほか' : ''}）`),
  )));
  // 公開の担当者(コーダー)にそのまま渡せるメモ
  const where = currentEntry()?.route || state.file || state.info.project?.name || '';
  reviewMemo = [
    `「くみかえ」でサイトを変更しました（${where}）。確認と公開をお願いします。`,
    '',
    '変更したファイル:',
    ...changes.map((c) => `- [${STATUS[c.status]}] ${c.file}${c.usedBy && c.usedBy.count > 1 ? `（${c.usedBy.count} ページで使用）` : ''}`),
  ].join('\n');
  $('review-note').hidden = $('review-copy').hidden = !saving || !changes.length;
  $('review-copy').textContent = '担当者に渡すメモをコピー';
  const added = changes.filter((c) => c.status === 'added');
  $('review-warn').hidden = saving || !added.length;
  $('review-warn').textContent = added.length ? `追加したページや画像（${added.length} 件）は削除されます。この操作は取り消せません。` : '';
  $('review').showModal();
}

async function submitReview(e) {
  e.preventDefault();
  $('review').close();
  await queue(async () => {
    try {
      const out = await call('POST', reviewMode === 'save' ? '/save' : '/discard', {});
      setHistory(out.history);
      flash(reviewMode === 'save' ? '保存しました' : '保存前の状態に戻しました');
      if (reviewMode === 'discard') {
        state.info.files = (await call('GET', '/info')).files;
        fillFiles();
        if (!currentEntry()) state.file = state.info.files[0].file;
        $('file').value = state.file ?? '';
        state.imageVersion++;
        await refresh();
        updatePreview();
        reloadPreview();
      }
    } catch (error) {
      await failed(error);
    }
  });
}

// ---------------------------------------------------------------- プロジェクトを開く

// 開いているサイトの各ファイルが、どこまで対応できるか
async function loadReport() {
  const report = await call('GET', '/report');
  const limited = report.files.filter((f) => !f.structure || f.errors);
  return { report, limited };
}

function reportSummary({ report, limited }) {
  const total = report.files.length;
  return [
    h('p', {}, h('strong', {}, 'このサイトでの対応状況　'),
      total ? `${total} 個の .astro ファイルのうち ${total - limited.length} 個は、並べ替え・追加・削除まですべて使えます。` : '.astro のファイルはありません（記事などのコンテンツを直せます）。'),
    limited.length > 0 && h('p', { class: 'dialog-path' }, `次の ${limited.length} 個は、色・文章・画像だけを直せます（特殊な書き方か、いま Astro のエラーがあるため）:`,
      h('br'), limited.slice(0, 12).map((f) => [h('code', {}, f.file.replace(/^src\//, '')), ' '])),
    !report.compiler && h('p', { class: 'dialog-error' }, 'このサイトに Astro が入っていないため、書き換えたあとの確認ができません。サイトのフォルダで npm install を実行してから開き直してください。'),
  ];
}

function openChooser(required) {
  const recent = state.info.recent || [];
  $('chooser-report').replaceChildren();
  if (state.info.project) loadReport().then((r) => $('chooser-report').replaceChildren(...reportSummary(r).filter(Boolean))).catch(() => {});
  $('chooser-cancel').hidden = required;
  $('chooser-error').hidden = true;
  $('chooser-recent').replaceChildren(...recent.map((p) => h('button', { type: 'button', onclick: () => submitChooser(null, p) },
    h('strong', {}, p.split(/[\\/]/).pop()), h('code', {}, p))));
  $('chooser-path').value = '';
  $('chooser').showModal();
}

async function submitChooser(e, given) {
  e?.preventDefault();
  if (state.dirty) {
    $('chooser-error').textContent = '保存していない変更があります。先に「保存する」か「保存前に戻す」を選んでから、別のサイトを開いてください。';
    $('chooser-error').hidden = false;
    return;
  }
  try {
    await call('POST', '/open', { path: given || $('chooser-path').value });
    location.reload();
  } catch (error) {
    $('chooser-error').textContent = error.message;
    $('chooser-error').hidden = false;
  }
}

// ---------------------------------------------------------------- 起動

function fileLabel(f) {
  if (f.kind === 'layout') return f.file.replace(/^src\/layouts\//, '');
  const where = f.route ?? `${f.file.replace(/^src\/pages/, '').replace(/\.astro$/, '')}　ひな形`;
  return f.title ? `${f.title}（${where}）` : where;
}

function fillFiles() {
  const pages = state.info.files.filter((f) => f.kind === 'page');
  const layouts = state.info.files.filter((f) => f.kind === 'layout');
  const options = (list) => list.map((f) => h('option', { value: f.file ?? '' }, fileLabel(f)));
  const site = state.info.files.filter((f) => f.kind === 'site');
  $('file').replaceChildren(site.length ? h('option', { value: '' }, 'サイト全体（記事などのコンテンツ）') : h('optgroup', { label: 'ページ' }, options(pages)));
  if (layouts.length) $('file').append(h('optgroup', { label: '共通レイアウト（ヘッダー・フッターなど）' }, options(layouts)));
  return { pages, layouts };
}

async function selectFile(file) {
  state.file = file;
  state.openGroups.clear();
  if (state.find?.mode === 'pick') state.find = null;
  $('dup-open').disabled = currentEntry()?.kind !== 'page';
  try {
    await queue(refresh);
  } catch (error) {
    toast(error.message);
  }
  updatePreview();
}

async function init() {
  state.info = await call('GET', '/info');

  for (const dialog of document.querySelectorAll('dialog')) {
    for (const button of dialog.querySelectorAll('[data-close]')) button.addEventListener('click', () => dialog.close());
  }
  $('review-copy').addEventListener('click', copyMemo);
  $('help-open').addEventListener('click', () => $('help').showModal());
  $('chooser-form').addEventListener('submit', submitChooser);
  $('chooser-pick').addEventListener('click', async () => {
    const { path } = await call('POST', '/pick-folder', {}).catch(() => ({ path: null }));
    if (path) $('chooser-path').value = path;
  });
  $('chooser').addEventListener('cancel', (e) => { if (!state.info.project) e.preventDefault(); });

  if (!state.info.project) {
    $('project').textContent = 'プロジェクトを開く';
    openChooser(true);
    return;
  }

  $('project').textContent = state.info.project.name;
  $('project').addEventListener('click', () => openChooser(false));
  document.title = `くみかえ｜${state.info.project.name}`;
  setHistory(state.info.history);

  const { pages, layouts } = fillFiles();
  $('file').addEventListener('change', () => selectFile($('file').value || null));

  for (const tab of document.querySelectorAll('[role="tab"]')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('[role="tab"]')) t.setAttribute('aria-selected', String(t === tab));
      clearMarks('place');
      if (state.find) closeFind(); else showFind(false);
    });
  }

  for (const button of document.querySelectorAll('[data-width]')) {
    button.addEventListener('click', () => {
      state.width = button.dataset.width;
      for (const b of document.querySelectorAll('[data-width]')) b.setAttribute('aria-pressed', String(b === button));
      layoutFrame();
    });
  }

  let searchTimer;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = $('search').value.trim();
      if (q.length < 2) { if (state.find?.mode === 'search') { state.find = null; renderFind(); } return; }
      try {
        await runSearch(q);
        clearMarks('pick');
        renderFind();
      } catch (error) { toast(error.message); }
    }, 250);
  });
  $('inspect').addEventListener('click', () => setInspect(!state.inspect));
  $('preview').addEventListener('load', onPreviewLoad);

  $('parts-filter').addEventListener('input', renderParts);
  $('dup-open').addEventListener('click', openDuplicate);
  $('dup-form').addEventListener('submit', submitDuplicate);
  $('dup-name').addEventListener('input', dupPath);
  $('save').addEventListener('click', () => openReview('save'));
  $('discard').addEventListener('click', () => openReview('discard'));
  $('review-form').addEventListener('submit', submitReview);

  $('undo').addEventListener('click', () => travel('undo'));
  $('redo').addEventListener('click', () => travel('redo'));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.inspect) setInspect(false);
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key === 's') { e.preventDefault(); if (state.dirty) openReview('save'); return; }
    if (key !== 'z' || e.target.matches('input[type="text"], input[type="search"], textarea')) return;
    e.preventDefault();
    const button = e.shiftKey ? $('redo') : $('undo');
    if (!button.disabled) button.click();
  });
  window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });

  // コーダーが裏でファイルを書き換えていても、戻ってきたときに最新を読む
  window.addEventListener('focus', () => {
    if (!state.dragging && !document.querySelector('dialog[open]') && !document.activeElement?.matches('input')) queue(refresh).catch(() => {});
  });
  new ResizeObserver(layoutFrame).observe($('viewport'));

  // 対応しきれないファイルがあるサイトでは、最初に知らせる
  loadReport().then(({ report, limited }) => {
    if (!report.compiler) toast('このサイトに Astro が入っていないため、書き換えたあとの確認ができません。サイトのフォルダで npm install を実行してから開き直してください。');
    else if (limited.length) toast(`このサイトには、並べ替えに対応できないファイルが ${limited.length} 個あります（色・文章・画像は直せます）。左上のサイト名を押すと一覧が出ます。`);
  }).catch(() => {});

  const first = pages.find((f) => f.route === '/') || pages[0] || layouts[0] || state.info.files.find((f) => f.kind === 'site');
  if (!first) {
    $('panel-blocks').append(h('p', { class: 'empty' }, 'src/pages に .astro ファイルが見つかりません。'));
    return;
  }
  $('file').value = first.file ?? '';
  await selectFile(first.file);
  watchPreview();

  // はじめて開いた人には、使い方を一度だけ出す
  try {
    if (!localStorage.getItem('kumikae-help-seen') && !document.querySelector('dialog[open]')) {
      localStorage.setItem('kumikae-help-seen', '1');
      $('help').showModal();
    }
  } catch { /* 記録できないブラウザでは出さない */ }
}

init().catch((error) => toast(error.message));
