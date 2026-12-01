// .astro ファイルを「書式を一切崩さずに」読み書きするための小さなパーサー。
// AST から再生成するのではなく、元ソース上の位置(オフセット)だけを求め、
// 必要な範囲だけを差し替える。コーダーが書いた整形・コメントはそのまま残る。

import { isColorValue, TOKEN } from './css.mjs';

const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const RAW = new Set(['script', 'style']);
// 並べ替えの対象にしない要素（動かすとページが壊れるもの）
const FIXED = new Set('html head body title meta link script style slot base'.split(' '));

// 部品を使わずに書かれたページでは、これらの要素を「ブロック」として扱う
const SECTIONING = new Set('section article header footer aside nav main'.split(' '));

const COLORISH = /colou?r|bg|background|accent|tint|fill|stroke/i;
const ENUMISH = /colou?r|bg|background|theme|tone|variant|accent|scheme|palette|appearance|mode/i;
const IMAGEISH = /image|img|url|src|photo|picture/i;

// ---------------------------------------------------------------- frontmatter

export function splitFrontmatter(src) {
  const none = { has: false, fmStart: 0, fmEnd: 0, templateStart: 0 };
  const open = /^(﻿?\s*)---[ \t]*\r?\n/.exec(src);
  if (!open) return none;
  const fmStart = open[0].length;
  const closeRe = /\n---[ \t]*(\r?\n|$)/g;
  closeRe.lastIndex = fmStart - 1;
  const close = closeRe.exec(src);
  if (!close) return none;
  return { has: true, fmStart, fmEnd: close.index + 1, templateStart: close.index + close[0].length };
}

// ---------------------------------------------------------------- template

export function parseAstro(src) {
  const fm = splitFrontmatter(src);
  const n = src.length;
  let i = fm.templateStart;

  const closeTagRe = /<\/([A-Za-z][\w.:-]*)?\s*>/y;

  function skipString(p) {
    const q = src[p];
    p++;
    while (p < n) {
      const c = src[p];
      if (c === '\\') { p += 2; continue; }
      if (c === q) return p + 1;
      if (c === '\n') return p;
      p++;
    }
    return n;
  }

  function skipTemplate(p, sink) {
    p++;
    while (p < n) {
      const c = src[p];
      if (c === '\\') { p += 2; continue; }
      if (c === '`') return p + 1;
      if (c === '$' && src[p + 1] === '{') { p = skipExpr(p + 1, sink); continue; }
      p++;
    }
    return n;
  }

  // `<` がタグの開始か(比較演算子ではないか)を直前の文脈から判定する
  function tagContext(p) {
    const before = src.slice(Math.max(0, p - 12), p).trimEnd();
    return /(^|[(,>&|?:{[=!;}])$/.test(before) || /\b(return|yield)$/.test(before);
  }

  // src[p] === '{' から対応する '}' の直後までを返す
  function skipExpr(p, sink) {
    let depth = 0;
    while (p < n) {
      const c = src[p];
      if (c === '{') { depth++; p++; continue; }
      if (c === '}') { depth--; p++; if (depth === 0) return p; continue; }
      if (c === '"' || c === "'") { p = skipString(p); continue; }
      if (c === '`') { p = skipTemplate(p, sink); continue; }
      if (c === '/' && src[p + 1] === '/') { const e = src.indexOf('\n', p); p = e < 0 ? n : e; continue; }
      if (c === '/' && src[p + 1] === '*') { const e = src.indexOf('*/', p + 2); p = e < 0 ? n : e + 2; continue; }
      if (c === '<') {
        if (src.startsWith('<!--', p)) { const e = src.indexOf('-->', p + 4); p = e < 0 ? n : e + 3; continue; }
        if (/[A-Za-z>]/.test(src[p + 1] || '') && tagContext(p)) {
          const save = i;
          i = p;
          const embedded = parseElement([]);
          if (sink) sink.push(embedded);
          p = i;
          i = save;
          continue;
        }
      }
      p++;
    }
    return n;
  }

  function parseElement(stack) {
    const start = i;
    i++;
    const nameRe = /[A-Za-z][\w.:-]*/y;
    nameRe.lastIndex = i;
    const nm = nameRe.exec(src);
    const name = nm ? nm[0] : '';
    i += name.length;
    const nameEnd = i;
    const attrs = [];
    let selfClosing = false;

    while (i < n) {
      while (i < n && /\s/.test(src[i])) i++;
      if (i >= n) break;
      if (src[i] === '>') { i++; break; }
      if (src[i] === '/' && src[i + 1] === '>') { selfClosing = true; i += 2; break; }
      if (src[i] === '/') { i++; continue; }
      if (src[i] === '{') {
        const s = i;
        i = skipExpr(i);
        attrs.push({ kind: 'spread', name: null, start: s, end: i });
        continue;
      }
      const attrRe = /[^\s=>/{]+/y;
      attrRe.lastIndex = i;
      const am = attrRe.exec(src);
      if (!am) { i++; continue; }
      const attr = { name: am[0], start: i, end: 0, kind: 'bool' };
      i += am[0].length;
      let j = i;
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] === '=') {
        j++;
        while (j < n && /\s/.test(src[j])) j++;
        i = j;
        const q = src[i];
        if (q === '"' || q === "'") {
          const e = src.indexOf(q, i + 1);
          const end = e < 0 ? n : e;
          attr.kind = 'quoted';
          attr.value = src.slice(i + 1, end);
          attr.valueStart = i + 1;
          attr.valueEnd = end;
          i = Math.min(n, end + 1);
        } else if (q === '{') {
          const s = i;
          i = skipExpr(i);
          attr.kind = 'expr';
          attr.code = src.slice(s + 1, i - 1).trim();
        } else if (q === '`') {
          const s = i;
          i = skipTemplate(i);
          attr.kind = 'expr';
          attr.code = src.slice(s, i);
        } else {
          const bareRe = /[^\s>]+/y;
          bareRe.lastIndex = i;
          const bm = bareRe.exec(src);
          attr.kind = 'quoted';
          attr.value = bm ? bm[0] : '';
          attr.valueStart = i;
          attr.valueEnd = i + attr.value.length;
          i += attr.value.length;
        }
      }
      attr.end = i;
      attrs.push(attr);
    }

    const node = { type: 'element', name, start, nameEnd, openEnd: i, end: i, attrs, selfClosing, children: [] };
    if (selfClosing || VOID.has(name)) return node;

    if (RAW.has(name.toLowerCase()) || attrs.some((a) => a.name === 'is:raw')) {
      const re = new RegExp(`</${name.replace(/[.$]/g, '\\$&')}\\s*>`, 'ig');
      re.lastIndex = i;
      const c = re.exec(src);
      if (c) { node.closeStart = c.index; i = c.index + c[0].length; } else { node.closeStart = n; i = n; }
      node.end = i;
      return node;
    }

    stack.push(name);
    node.children = parseChildren(stack);
    stack.pop();
    closeTagRe.lastIndex = i;
    const c = closeTagRe.exec(src);
    node.closeStart = i;
    if (c && (c[1] || '') === name) i += c[0].length;
    node.end = i;
    return node;
  }

  function parseChildren(stack) {
    const children = [];
    let textStart = -1;
    const flush = () => {
      if (textStart >= 0 && i > textStart) children.push({ type: 'text', start: textStart, end: i });
      textStart = -1;
    };
    while (i < n) {
      const ch = src[i];
      if (ch === '<') {
        if (src.startsWith('<!--', i)) {
          flush();
          const e = src.indexOf('-->', i + 4);
          const end = e < 0 ? n : e + 3;
          children.push({ type: 'comment', start: i, end, text: src.slice(i + 4, e < 0 ? n : e).trim() });
          i = end;
          continue;
        }
        if (src[i + 1] === '!') {
          flush();
          const e = src.indexOf('>', i);
          const end = e < 0 ? n : e + 1;
          children.push({ type: 'doctype', start: i, end });
          i = end;
          continue;
        }
        if (src[i + 1] === '/') {
          closeTagRe.lastIndex = i;
          const m = closeTagRe.exec(src);
          if (m && stack.includes(m[1] || '')) { flush(); return children; }
        } else if (/[A-Za-z>]/.test(src[i + 1] || '')) {
          flush();
          children.push(parseElement(stack));
          continue;
        }
        if (textStart < 0) textStart = i;
        i++;
        continue;
      }
      if (ch === '{') {
        flush();
        const start = i;
        const elements = [];
        i = skipExpr(i, elements);
        const raw = src.slice(start, i);
        const jsxComment = /^\{\s*\/\*([\s\S]*?)\*\/\s*\}$/.exec(raw);
        if (jsxComment) children.push({ type: 'comment', start, end: i, text: jsxComment[1].trim() });
        else children.push({ type: 'expr', start, end: i, elements });
        continue;
      }
      if (textStart < 0) textStart = i;
      i++;
    }
    flush();
    return children;
  }

  const children = parseChildren([]);
  return { fm, root: { type: 'root', name: '', start: fm.templateStart, end: n, children, attrs: [] } };
}

// ---------------------------------------------------------------- imports / props

export function parseImports(src) {
  const fm = splitFrontmatter(src);
  const map = {};
  if (!fm.has) return map;
  const code = src.slice(fm.fmStart, fm.fmEnd);
  const re = /import\s+(?!type\b)([^'";]+?)\s+from\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(code))) {
    const clause = m[1];
    const source = m[2];
    const braces = /\{([^}]*)\}/.exec(clause);
    const def = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(def)) map[def] = { source, imported: 'default' };
    if (braces) {
      for (const part of braces[1].split(',')) {
        const pm = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
        if (pm) map[pm[2] || pm[1]] = { source, imported: pm[1] };
      }
    }
  }
  return map;
}

function matchBrace(code, open) {
  let depth = 0;
  for (let p = open; p < code.length; p++) {
    const c = code[p];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      p++;
      while (p < code.length && code[p] !== q) { if (code[p] === '\\') p++; p++; }
      continue;
    }
    if (c === '/' && code[p + 1] === '/') { const e = code.indexOf('\n', p); p = e < 0 ? code.length : e; continue; }
    if (c === '/' && code[p + 1] === '*') { const e = code.indexOf('*/', p + 2); p = e < 0 ? code.length : e + 1; continue; }
    if (c === '{') depth++;
    if (c === '}') { depth--; if (depth === 0) return p; }
  }
  return -1;
}

function splitTop(text, sep) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (let p = 0; p < text.length; p++) {
    const c = text[p];
    if (c === '"' || c === "'" || c === '`') {
      const s = p;
      p++;
      while (p < text.length && text[p] !== c) { if (text[p] === '\\') p++; p++; }
      buf += text.slice(s, p + 1);
      continue;
    }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (depth === 0 && c === sep) { out.push(buf); buf = ''; continue; }
    buf += c;
  }
  out.push(buf);
  return out;
}

function cleanDoc(text) {
  for (const line of text.split('\n')) {
    const t = line.replace(/^\s*\*+\s?/, '').trim();
    if (t && !t.startsWith('@')) return t;
  }
  return null;
}

// interface Props の中身を「メンバー + 直前/行末コメント」に分ける
function splitMembers(body) {
  const out = [];
  let buf = '';
  let doc = null;
  let depth = 0;
  let sameLine = false;
  const flush = () => {
    const text = buf.trim();
    if (text) { out.push({ text, doc }); doc = null; }
    buf = '';
  };
  const comment = (text) => {
    if (buf.trim()) { flush(); if (!out.at(-1).doc) out.at(-1).doc = text; }
    else if (sameLine && out.length && !out.at(-1).doc) out.at(-1).doc = text;
    else if (text) doc = text;
  };
  for (let p = 0; p < body.length; p++) {
    const c = body[p];
    if (c === '/' && body[p + 1] === '*') {
      const e = body.indexOf('*/', p + 2);
      const end = e < 0 ? body.length : e;
      comment(cleanDoc(body.slice(p + 2, end)));
      p = end + 1;
      continue;
    }
    if (c === '/' && body[p + 1] === '/') {
      const e = body.indexOf('\n', p);
      const end = e < 0 ? body.length : e;
      comment(body.slice(p + 2, end).trim() || null);
      p = end - 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const s = p;
      p++;
      while (p < body.length && body[p] !== c) { if (body[p] === '\\') p++; p++; }
      buf += body.slice(s, p + 1);
      continue;
    }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (depth === 0 && (c === ';' || c === ',')) { flush(); sameLine = true; continue; }
    if (depth === 0 && c === '\n') {
      const next = /^\s*(\S)/.exec(body.slice(p + 1))?.[1];
      const t = buf.trim();
      if (t && next !== '|' && next !== '&' && !/[:|&]$/.test(t)) flush();
      sameLine = false;
    }
    buf += c;
  }
  flush();
  return out;
}

/** コンポーネントの Props 定義と初期値を読む */
export function parseComponentProps(src) {
  const fm = splitFrontmatter(src);
  if (!fm.has) return [];
  const code = src.slice(fm.fmStart, fm.fmEnd);
  const props = new Map();

  const head = /(?:interface\s+Props\b[^{]*|type\s+Props\s*=\s*)\{/.exec(code);
  if (head) {
    const open = head.index + head[0].length - 1;
    const close = matchBrace(code, open);
    if (close > open) {
      for (const member of splitMembers(code.slice(open + 1, close))) {
        const mm = /^(?:readonly\s+)?['"]?([A-Za-z_$][\w$-]*)['"]?\s*(\?)?\s*:\s*([\s\S]+)$/.exec(member.text);
        if (!mm) continue;
        const type = mm[3].trim();
        const parts = splitTop(type, '|').map((s) => s.trim()).filter(Boolean);
        const lits = parts.map((p) => /^(['"])(.*)\1$/.exec(p));
        const options = parts.length && lits.every(Boolean) ? lits.map((l) => l[2]) : null;
        props.set(mm[1], { name: mm[1], type, options, doc: member.doc || null, default: null, optional: !!mm[2] });
      }
    }
  }

  const re = /(?:const|let|var)\s*\{/g;
  let d;
  while ((d = re.exec(code))) {
    const open = d.index + d[0].length - 1;
    const close = matchBrace(code, open);
    if (close < 0) continue;
    if (!/^\s*(?::[^=;]+)?=\s*Astro\.props\b/.test(code.slice(close + 1))) continue;
    for (const part of splitTop(code.slice(open + 1, close), ',')) {
      const pm = /^\s*([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_$][\w$]*\s*)?(?:=\s*([\s\S]+?))?\s*$/.exec(part);
      if (!pm) continue;
      const lit = pm[2] && /^(['"`])([^'"`$\\]*)\1$/.exec(pm[2].trim());
      const p = props.get(pm[1]) || { name: pm[1], type: null, options: null, doc: null, default: null, optional: true };
      if (lit) p.default = lit[2];
      if (pm[2]) p.optional = true;
      props.set(pm[1], p);
    }
    break;
  }
  return [...props.values()];
}

// ---------------------------------------------------------------- page model

const isComponent = (name) => /^[A-Z]/.test(name) && name !== 'Fragment';

// 変数や式を使っているブロックは、そのページのプログラムに依存している
/** 中にある最初の見出し(h1〜h6)の、そのまま書かれた文字 */
export function headingOf(node, src) {
  for (const child of node.children || []) {
    if (child.type !== 'element') continue;
    if (/^h[1-6]$/.test(child.name)) {
      const text = child.children.filter((c) => c.type === 'text').map((c) => src.slice(c.start, c.end)).join(' ').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 30);
    }
    const inner = headingOf(child, src);
    if (inner) return inner;
  }
  return null;
}

/** 見出しが無い要素の呼び名: 中に最初に出てくる文字 */
function firstText(node, src) {
  for (const child of node.children || []) {
    if (child.type === 'text') {
      const text = src.slice(child.start, child.end).replace(/\s+/g, ' ').trim();
      if (text) return text.length > 18 ? `${text.slice(0, 18)}…` : text;
    } else if (child.type === 'element') {
      const inner = firstText(child, src);
      if (inner) return inner;
    }
  }
  return null;
}

function isDynamic(node) {
  if (node.attrs.some((a) => a.kind === 'expr' || a.kind === 'spread')) return true;
  return (node.children || []).some((c) => c.type === 'expr' || (c.type === 'element' && isDynamic(c)));
}
const join = (prefix, idx) => (prefix === '' ? String(idx) : `${prefix}.${idx}`);

function isItem(node) {
  if (node.type === 'expr') return true;
  if (node.type !== 'element') return false;
  if (FIXED.has(node.name)) return false;
  return !node.attrs.some((a) => a.name === 'slot');
}

export function nodeAt(root, id) {
  let node = root;
  if (id === '') return node;
  for (const part of id.split('.')) {
    node = node?.children?.[Number(part)];
    if (!node) return null;
  }
  return node;
}

// 直前の行にあるコメントは、そのブロックの「見出し」として一緒に動かす
function attachedStart(container, idx, src) {
  const kids = container.children;
  let start = kids[idx].start;
  let j = idx - 1;
  while (j >= 0) {
    let k = j;
    if (kids[k].type === 'text') {
      const t = src.slice(kids[k].start, kids[k].end);
      if (t.trim() !== '' || (t.match(/\n/g) || []).length > 1) break;
      k--;
    }
    if (k < 0 || kids[k].type !== 'comment') break;
    const before = kids[k - 1];
    const ownLine = !before || (before.type === 'text' && src.slice(before.start, before.end).includes('\n'));
    if (!ownLine) break;
    start = kids[k].start;
    j = k - 1;
  }
  return start;
}

export function findConsts(src) {
  const fm = splitFrontmatter(src);
  const out = new Map();
  if (!fm.has) return out;
  const code = src.slice(fm.fmStart, fm.fmEnd);
  const seen = new Set();
  for (const m of code.matchAll(/(?:^|[;\n])[ \t]*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>[\] |]+)?=\s*(['"])([^'"\\\n]*)\2/g)) {
    // 同じ名前が 2 回出てくる場合は、どちらを指すか決められないので扱わない
    if (seen.has(m[1])) { out.delete(m[1]); continue; }
    seen.add(m[1]);
    const start = fm.fmStart + m.index + m[0].length - 1 - m[3].length;
    out.set(m[1], { start, end: start + m[3].length, value: m[3], quote: m[2] });
  }
  return out;
}

/** --- の中の const の文字列を書き換える */
export function applyConst(src, name, value) {
  const target = findConsts(src).get(name);
  if (!target) throw new Error('設定値が見つかりません');
  if (/[\\\n\r`]/.test(value) || value.includes(target.quote)) throw new Error('使えない文字が含まれています');
  return src.slice(0, target.start) + value + src.slice(target.end);
}

function literalValue(attr, consts) {
  // bg={brand} のように、このファイルの中で決めている文字を渡しているだけなら、その定義元を書き換えられる
  if (attr.kind === 'expr' && consts?.has(attr.code)) return { value: consts.get(attr.code).value, editable: true, via: attr.code };
  if (attr.kind === 'quoted') return { value: attr.value, editable: true };
  if (attr.kind === 'expr') {
    const m = /^(['"`])([^'"`$\\\n]*)\1$/.exec(attr.code);
    if (m) return { value: m[2], editable: true };
    return { value: null, editable: false, code: attr.code };
  }
  return { value: null, editable: false, code: '' };
}

const infoOf = (found) => (Array.isArray(found) ? { props: found, file: null } : found || { props: null, file: null });

function itemProps(node, declared, consts) {
  const out = [];
  const seen = new Set();
  for (const p of declared || []) {
    const attr = node.attrs.find((a) => a.name === p.name);
    const cur = attr ? literalValue(attr, consts) : null;
    let type = null;
    if (p.options) {
      if (ENUMISH.test(p.name) && !IMAGEISH.test(p.name)) type = 'enum';
    } else if (!p.type || /\bstring\b/.test(p.type)) {
      if (isColorValue(cur?.value ?? p.default ?? '')) type = 'color';
      else if (COLORISH.test(p.name) && !IMAGEISH.test(p.name)) type = 'color';
    }
    if (!type && attr && cur.editable && /\bstring\b/.test(p.type || '') && !p.options && !/^(class|id|href|src|slot)$/.test(p.name) && !IMAGEISH.test(p.name) && !IMAGE_EXT.test(cur.value)) type = 'text';
    // title={open ? '受付中' : '終了'} のように、式の中に文章が書かれている設定も出す(中の文章をそれぞれ直せる)
    if (!type && attr && !cur.editable && /['"]/.test(cur.code || '') && /\bstring\b/.test(p.type || '') && !p.options && !/^(class|id|href|src|slot)$/.test(p.name) && !IMAGEISH.test(p.name)) type = 'text';
    if (!type) continue;
    seen.add(p.name);
    out.push({
      name: p.name, label: p.doc, type, options: p.options,
      value: cur?.value ?? null, default: p.default, set: !!attr,
      editable: attr ? cur.editable : true, code: cur?.code ?? null, via: cur?.via ?? null,
    });
  }
  for (const attr of node.attrs) {
    if (!attr.name || seen.has(attr.name)) continue;
    const cur = literalValue(attr, consts);
    if (cur.editable && isColorValue(cur.value)) {
      out.push({ name: attr.name, label: null, type: 'color', options: null, value: cur.value, default: null, set: true, editable: true, code: null, via: cur.via ?? null });
    }
  }
  return out;
}

function snippetOf(node, src) {
  const raw = src.slice(node.start, node.type === 'element' ? node.openEnd : node.end).replace(/\s+/g, ' ');
  return raw.length > 70 ? `${raw.slice(0, 68)}…` : raw;
}

/**
 * ページを「並べ替えできるブロックのまとまり」の木として返す。
 * propsFor(componentName) は Props 定義(なければ null)を返す関数。
 */
export function buildPageModel(src, propsFor = () => null) {
  const { root } = parseAstro(src);
  const consts = findConsts(src);

  function collect(container, cid) {
    // <head> の中(メタ情報の部品)は、並べ替えるブロックではない
    if (container.type === 'element' && container.name === 'head') return [];
    const kids = container.children || [];
    const entries = kids.map((node, idx) => ({ node, idx })).filter(({ node }) => isItem(node));
    const blocky = entries.filter(({ node }) => node.type === 'element' && (isComponent(node.name) || SECTIONING.has(node.name)));
    const hasComponent = blocky.some(({ node }) => isComponent(node.name)) || blocky.length >= 2;
    if (!hasComponent) {
      return kids.flatMap((node, idx) => (node.type === 'element' ? collect(node, join(cid, idx)) : []));
    }
    return [{
      id: cid,
      container: container.type === 'root' ? null : container.name || 'Fragment',
      items: entries.map(({ node, idx }) => {
        const id = join(cid, idx);
        const first = attachedStart(container, idx, src);
        let label = null;
        if (first < node.start) {
          const c = kids.slice(0, idx).reverse().find((k) => k.type === 'comment');
          label = c?.text.split('\n')[0].trim().slice(0, 40) || null;
        }
        if (node.type === 'expr') {
          return { id, kind: 'code', name: null, label, snippet: snippetOf(node, src), props: [], groups: [] };
        }
        const component = isComponent(node.name);
        const info = component ? infoOf(propsFor(node.name)) : null;
        return {
          dynamic: isDynamic(node),
          pos: node.start,
          // 見出しコメントが無いときの呼び名: 中にある最初の見出しの文字
          hint: component ? info.heading || null : headingOf(node, src) || firstText(node, src),
          id,
          kind: component ? 'component' : 'element',
          name: node.name || 'Fragment',
          label,
          snippet: component ? null : snippetOf(node, src),
          slot: !component && /<slot[\s/>]/.test(src.slice(node.start, node.end)),
          file: component ? info.file : null,
          props: component ? itemProps(node, info.props, consts) : [],
          groups: collect(node, id),
        };
      }),
    }];
  }

  // レイアウトのように「1 つだけで中身を包んでいる」ブロックは表示から省く
  function simplify(groups) {
    return groups.flatMap((g) => {
      for (const item of g.items) item.groups = simplify(item.groups);
      const only = g.items.length === 1 ? g.items[0] : null;
      if (only && only.groups.length > 0) {
        // 包んでいるだけのブロックは並びから外し、その設定(ページのタイトルなど)は「ページ全体の設定」として残す
        if (only.props.length && !only.groups[0].wrapper) only.groups[0].wrapper = { id: only.id, name: only.name, props: only.props, pos: only.pos };
        return only.groups;
      }
      return [g];
    });
  }

  return simplify(collect(root, ''));
}

export function findItem(groups, id) {
  for (const g of groups) {
    if (g.wrapper?.id === id) return g.wrapper;
    for (const item of g.items) {
      if (item.id === id) return item;
      const hit = findItem(item.groups, id);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------- edits

/** groupId のまとまりの中身を order(ブロック id の配列)の順に並べ替える */
export function applyReorder(src, groupId, order) {
  const { root } = parseAstro(src);
  const container = nodeAt(root, groupId);
  if (!container) throw new Error('並べ替える場所が見つかりません');
  const segs = container.children
    .map((node, idx) => ({ node, idx }))
    .filter(({ node }) => isItem(node))
    .map(({ node, idx }) => ({ id: join(groupId, idx), start: attachedStart(container, idx, src), end: node.end }));
  const ids = segs.map((s) => s.id);
  if (order.length !== ids.length || [...order].sort().join() !== [...ids].sort().join()) {
    throw new Error('ブロックの構成が変わっています');
  }
  let out = src.slice(0, segs[0].start);
  order.forEach((id, n) => {
    const seg = segs.find((s) => s.id === id);
    out += src.slice(seg.start, seg.end);
    out += src.slice(segs[n].end, n + 1 < segs.length ? segs[n + 1].start : src.length);
  });
  return out;
}

/** ブロックの属性を書き換える。value が null なら属性を取り除く(既定値に戻す) */
export function applyProp(src, itemId, name, value) {
  const { root } = parseAstro(src);
  const node = nodeAt(root, itemId);
  if (!node || node.type !== 'element') throw new Error('ブロックが見つかりません');
  const attr = node.attrs.find((a) => a.name === name);

  if (value === null) {
    if (!attr) return src;
    let s = attr.start;
    while (s > node.nameEnd && /\s/.test(src[s - 1])) s--;
    return src.slice(0, s) + src.slice(attr.end);
  }
  if (/[<>{}`\n\r]/.test(value) || (value.includes('"') && value.includes("'"))) throw new Error('使えない文字が含まれています');
  const q = value.includes('"') ? "'" : '"';
  const text = `${name}=${q}${value}${q}`;

  if (attr) return src.slice(0, attr.start) + text + src.slice(attr.end);

  const last = node.attrs.at(-1);
  const at = last ? last.end : node.nameEnd;
  let sep = ' ';
  if (last && src.slice(node.nameEnd, node.attrs[0].start).includes('\n')) {
    const lineStart = src.lastIndexOf('\n', last.start - 1) + 1;
    sep = `\n${/^[ \t]*/.exec(src.slice(lineStart))[0]}`;
  }
  return src.slice(0, at) + sep + text + src.slice(at);
}

/** <style> ブロックの中身の範囲を返す */
export function findStyleBlocks(src) {
  const { root } = parseAstro(src);
  const out = [];
  (function walk(node) {
    for (const child of node.children || []) {
      if (child.type !== 'element') continue;
      if (child.name === 'style') out.push({ start: child.openEnd, end: child.closeStart ?? child.end });
      else walk(child);
    }
  })(root);
  return out;
}

export const IMAGE_EXT = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

/** ファイルの中で参照している画像(import と、タグの属性に書かれたパス)の位置を返す */
export function findImageRefs(src) {
  const { fm, root } = parseAstro(src);
  const refs = [];
  if (fm.has) {
    const code = src.slice(fm.fmStart, fm.fmEnd);
    const re = /import\s+[^'";]*?from\s+(['"])([^'"]+)\1/g;
    let m;
    while ((m = re.exec(code))) {
      if (!IMAGE_EXT.test(m[2])) continue;
      const start = fm.fmStart + m.index + m[0].length - 1 - m[2].length;
      refs.push({ spec: m[2], start, end: start + m[2].length });
    }
  }
  eachElement(root, (el) => {
    for (const attr of el.attrs) {
      if (attr.kind === 'quoted' && IMAGE_EXT.test(attr.value)) refs.push({ spec: attr.value, start: attr.valueStart, end: attr.valueEnd });
    }
  });
  return refs;
}

/** テンプレートの中のすべてのタグをたどる。式 {…} の中にあるタグは embedded = true */
export function eachElement(node, fn, embedded = false) {
  for (const child of node.children || []) {
    if (child.type === 'element') {
      fn(child, embedded);
      eachElement(child, fn, embedded);
    } else if (child.type === 'expr') {
      for (const el of child.elements || []) {
        fn(el, true);
        eachElement(el, fn, true);
      }
    }
  }
}

/**
 * 閉じタグの位置が実際のソースと合っているかを確かめる。
 * 合わない(=このパーサーが読み違えている)ファイルでは、並べ替えのような大きな書き換えをさせない。
 */
export function isWellFormed(src) {
  const { root } = parseAstro(src);
  let ok = true;
  eachElement(root, (el) => {
    if (el.selfClosing || el.closeStart == null) return;
    const close = src.slice(el.closeStart, el.end);
    if (!new RegExp(`^</${el.name.replace(/[.$]/g, '\\$&')}\\s*>$`, 'i').test(close)) ok = false;
  });
  return ok;
}

const CODE_COLOR = /(['"`])(#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^'"`()]*\))\1/gi;

/**
 * CSS 以外の場所に書かれている色と、class の位置を返す。
 *   attr  … タグの属性(bg="#fff")と、style="…" の中の色
 *   code  … --- の中のプログラムに文字列として書かれた色(const brand = '#333')
 *   cls   … class="…" の中身
 */
export function scanAstroEntries(src) {
  const { fm, root } = parseAstro(src);
  const attr = [];
  const code = [];
  const cls = [];
  const exprStr = []; // 属性の式の中の文字列。あとで str の末尾に足す
  const exprStrings = (from, to) => {
    const out = [];
    for (const m of src.slice(from, to).matchAll(/(['"])([^'"\\\n`]*)\1/g)) {
      if (m[2].trim()) out.push({ start: from + m.index + 1, end: from + m.index + 1 + m[2].length, value: m[2] });
    }
    return out;
  };
  if (fm.has) {
    const text = src.slice(fm.fmStart, fm.fmEnd);
    for (const m of text.matchAll(CODE_COLOR)) {
      const start = fm.fmStart + m.index + 1;
      const lineStart = src.lastIndexOf('\n', start) + 1;
      const lineEnd = src.indexOf('\n', start);
      code.push({ start, end: start + m[2].length, value: m[2], snippet: src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd).trim().slice(0, 80) });
    }
  }
  eachElement(root, (el, embedded) => {
    const component = isComponent(el.name);
    for (const a of el.attrs) {
      // define:vars={{ accent: '#f59e0b' }} のように、属性の式の中に文字列で書かれた色
      if (a.kind === 'expr' && a.name) {
        const from = src.indexOf('=', a.start + a.name.length) + 1;
        const colored = new Set();
        for (const m of src.slice(from, a.end).matchAll(CODE_COLOR)) {
          colored.add(from + m.index + 1);
          attr.push({ start: from + m.index + 1, end: from + m.index + 1 + m[2].length, value: m[2], tag: el.name, attr: a.name, component, embedded: true, el: el.start });
        }
        const isClass = /^(class|class:list|className)$/.test(a.name);
        // 画面に出る文章になり得ない設定(リンク先・id・表示条件など)の中の文字列は拾わない
        const skip = !isClass && (/^(style|id|slot|href|src|srcset|name|type|rel|target|key|is|lang|role|for|method|action)$/.test(a.name) || /^(client|transition|server|set|define|data-|aria-(?!label))/.test(a.name) || /:/.test(a.name));
        if (!skip) {
          for (const t of exprStrings(from, a.end)) {
            if (colored.has(t.start)) continue;
            if (isClass) cls.push({ start: t.start, end: t.end, value: t.value, tag: el.name });
            else if (!IMAGE_EXT.test(t.value)) exprStr.push({ start: t.start, end: t.end, value: t.value, tag: el.name, attr: a.name, el: el.start });
          }
        }
        continue;
      }
      if (a.kind !== 'quoted' || !a.name) continue;
      if (a.name === 'class') { cls.push({ start: a.valueStart, end: a.valueEnd, value: a.value, tag: el.name }); continue; }
      if (a.name === 'style') {
        for (const t of a.value.matchAll(TOKEN)) {
          attr.push({ start: a.valueStart + t.index, end: a.valueStart + t.index + t[0].length, value: t[0], tag: el.name, attr: 'style', component, embedded });
        }
        continue;
      }
      if (/^(:|@|v-|on:|bind:|use:)/.test(a.name)) continue; // Vue / Svelte の、値がプログラムになっている属性
      if (isColorValue(a.value)) attr.push({ start: a.valueStart, end: a.valueEnd, value: a.value, tag: el.name, attr: a.name, component, embedded, el: el.start });
    }
  });
  // プログラムとして書かれた範囲 [from, to) の中の文字列('…' と "…")を返す
  const stringsIn = (from, to) => {
    const out = [];
    for (let p = from; p < to; p++) {
      const c = src[p];
      if (c === '/' && src[p + 1] === '/') { const e = src.indexOf('\n', p); p = e < 0 ? to : e; continue; }
      if (c === '/' && src[p + 1] === '*') { const e = src.indexOf('*/', p + 2); p = e < 0 ? to : e + 1; continue; }
      if (c === '`') { p++; while (p < to && src[p] !== '`') { if (src[p] === '\\') p++; p++; } continue; }
      if (c !== '"' && c !== "'") continue;
      let e = p + 1;
      let escaped = false;
      while (e < to && src[e] !== c && src[e] !== '\n') { if (src[e] === '\\') { escaped = true; e++; } e++; }
      if (e < to && src[e] === c) {
        const value = src.slice(p + 1, e);
        if (!escaped && value.trim()) out.push({ start: p + 1, end: e, value, line: src.slice(src.lastIndexOf('\n', p) + 1, p) });
      }
      p = e;
    }
    return out;
  };
  const snippetAt = (pos) => {
    const lineStart = src.lastIndexOf('\n', pos) + 1;
    const lineEnd = src.indexOf('\n', pos);
    return src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd).trim().slice(0, 80);
  };
  const isColorString = (v) => new RegExp(`^(?:${CODE_COLOR.source.replace(/^\(\['"`\]\)|\\1$/g, '')})$`, 'i').test(v);

  // プログラム内の文字列('当日焙煎' など)。import の行や、色として拾ったものは除く
  const str = [];
  if (fm.has) {
    const colorAt = new Set(code.map((c) => c.start));
    for (const t of stringsIn(fm.fmStart, fm.fmEnd)) {
      if (colorAt.has(t.start) || /^\s*import\b|\bfrom\s*$|\bimport\s*\(\s*$/.test(t.line)) continue;
      str.push({ start: t.start, end: t.end, value: t.value });
    }
  }

  // テンプレートの式 {…} の中に書かれた文字列・色。{open ? '受付中' : '終了'} など。
  // 式の中にあるタグの部分は、タグとして別に読むので飛ばす
  (function eachExpr(node) {
    for (const child of node.children || []) {
      if (child.type === 'element') { eachExpr(child); continue; }
      if (child.type !== 'expr') continue;
      const inner = [...(child.elements || [])].sort((x, y) => x.start - y.start);
      let from = child.start + 1;
      for (const range of [...inner, { start: child.end - 1, end: child.end }]) {
        for (const t of stringsIn(from, range.start)) {
          if (isColorString(t.value)) code.push({ start: t.start, end: t.end, value: t.value, snippet: snippetAt(t.start) });
          else str.push({ start: t.start, end: t.end, value: t.value });
        }
        from = range.end;
      }
      for (const el of inner) eachExpr(el);
    }
  })(root);

  const text = [];
  const ptext = [];
  const textOf = (el) => {
    for (const child of el.children || []) {
      if (child.type !== 'text') continue;
      const raw = src.slice(child.start, child.end);
      const core = raw.trim();
      if (!core) continue;
      const start = child.start + raw.indexOf(core);
      text.push({ start, end: start + core.length, value: core, tag: el.name || 'Fragment' });
    }
  };
  eachElement(root, (el) => {
    if (el.name !== 'style' && el.name !== 'script') textOf(el);
    if (!isComponent(el.name)) return;
    for (const a of el.attrs) {
      if (a.kind !== 'quoted' || !a.name || a.name.includes(':') || /^(class|style|id|slot)$/.test(a.name)) continue;
      if (!a.value.trim() || isColorValue(a.value) || IMAGE_EXT.test(a.value)) continue;
      ptext.push({ start: a.valueStart, end: a.valueEnd, value: a.value, tag: el.name, attr: a.name });
    }
  });
  str.push(...exprStr);
  return { attr, code, cls, text, str, ptext };
}

// ---------------------------------------------------------------- ブロックの追加・削除

const lineStartOf = (src, pos) => src.lastIndexOf('\n', pos - 1) + 1;

function locate(src, itemId) {
  const { root } = parseAstro(src);
  const cut = itemId.lastIndexOf('.');
  const container = nodeAt(root, cut < 0 ? '' : itemId.slice(0, cut));
  const idx = Number(cut < 0 ? itemId : itemId.slice(cut + 1));
  const node = container?.children?.[idx];
  if (!node || !isItem(node)) throw new Error('ブロックが見つかりません');
  const start = attachedStart(container, idx, src);
  const ls = lineStartOf(src, start);
  const before = src.slice(ls, start);
  const nl = src.indexOf('\n', node.end);
  const after = src.slice(node.end, nl < 0 ? src.length : nl);
  // 自分だけで行を使っている(前後に別のものが無い)か
  const ownLines = before.trim() === '' && after.trim() === '';
  const items = container.children.map((n, i) => ({ n, i })).filter(({ n }) => isItem(n));
  const blank = items.some(({ n, i }, k) => k > 0 && /\n[ \t]*\r?\n/.test(src.slice(items[k - 1].n.end, attachedStart(container, i, src))));
  const order = items.findIndex(({ i }) => i === idx);
  return {
    container, node, start, end: node.end, indent: ownLines ? before : '', ownLines, lineStart: ls, lineEnd: nl < 0 ? src.length : nl, blank,
    first: order === 0, last: order === items.length - 1,
  };
}

/** ブロックの元のソース(直前の見出しコメントを含む)を、字下げを外した形で取り出す */
export function blockSource(src, itemId) {
  const at = locate(src, itemId);
  const indent = src.slice(lineStartOf(src, at.start), at.start);
  const text = src.slice(at.start, at.end);
  const names = new Set();
  if (at.node.type === 'element') {
    if (isComponent(at.node.name)) names.add(at.node.name.split('.')[0]);
    eachElement(at.node, (el) => { if (isComponent(el.name)) names.add(el.name.split('.')[0]); });
  }
  return {
    text: /^[ \t]*$/.test(indent) ? text.split('\n').map((line, i) => (i && line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n') : text,
    components: [...names],
    dynamic: at.node.type !== 'element' || isDynamic(at.node),
  };
}

/** refId のブロックの前(where = 'before')か後ろ('after')に、text を差し込む */
export function applyInsert(src, refId, where, text) {
  const at = locate(src, refId);
  if (!at.ownLines) {
    return where === 'before' ? src.slice(0, at.start) + text + src.slice(at.start) : src.slice(0, at.end) + text + src.slice(at.end);
  }
  const body = text.split('\n').map((line) => (line.trim() ? at.indent + line : line)).join('\n');
  const gap = at.blank ? '\n\n' : '\n';
  if (where === 'before') return src.slice(0, at.lineStart) + body + gap + src.slice(at.lineStart);
  return src.slice(0, at.lineEnd) + gap + body + src.slice(at.lineEnd);
}

/** ブロックを取り除く(直前の見出しコメントも一緒に) */
export function applyRemove(src, itemId) {
  const at = locate(src, itemId);
  if (!at.ownLines) return src.slice(0, at.start) + src.slice(at.end);
  let s = at.lineStart;
  let e = Math.min(src.length, at.lineEnd + 1);
  // ブロックの間を空けていた空行が、二重に残ったり、先頭や末尾に取り残されたりしないようにする
  const blankAfter = /^[ \t]*\r?\n/.exec(src.slice(e));
  const blankBefore = /\n([ \t]*\r?\n)$/.exec(src.slice(0, s));
  if (blankAfter && (blankBefore || at.first)) e += blankAfter[0].length;
  else if (blankBefore && at.last) s -= blankBefore[1].length;
  return src.slice(0, s) + src.slice(e);
}

/** --- の中に import を足す。--- が無ければ作る */
export function addImports(src, list) {
  if (!list.length) return src;
  const lines = list.map((i) => `import ${i.name} from '${i.spec}';`).join('\n');
  const fm = splitFrontmatter(src);
  if (!fm.has) return `---\n${lines}\n---\n${src}`;
  const code = src.slice(fm.fmStart, fm.fmEnd);
  let last = -1;
  for (const m of code.matchAll(/^[ \t]*import\b[^'"]*['"][^'"]+['"][ \t]*;?[ \t]*$/gm)) last = m.index + m[0].length;
  if (last < 0) return `${src.slice(0, fm.fmStart)}${lines}\n${src.slice(fm.fmStart)}`;
  const at = fm.fmStart + last;
  return `${src.slice(0, at)}\n${lines}${src.slice(at)}`;
}

/** 部品ファイルの最初の見出し。ブロックの呼び名に使う */
export function firstHeading(src) {
  return headingOf(parseAstro(src).root, src);
}

/** このパーサーが読み取ったタグの位置(開始-終了)の一覧。公式コンパイラの結果と突き合わせるために使う */
export function elementSpans(src) {
  const spans = [];
  eachElement(parseAstro(src).root, (el) => spans.push(`${el.start}-${el.end}`));
  return spans;
}
