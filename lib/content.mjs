// .astro 以外に書かれている文章の在りか。
//   データ(.ts / .js / .json) … サイト名やメニューなど、文字列として書かれたもの
//   コンテンツ(.md / .mdx)   … 記事のタイトルや本文
// どれも「文字列の中身」や「行の文字」の位置だけを返し、その範囲だけを差し替える。

import { isColorValue } from './css.mjs';

const looksLikeColor = (v) => /^#[0-9a-f]{3,8}$/i.test(v) || /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i.test(v) ? isColorValue(v) : false;
// 画面に出る文章ではなさそうな値(パス・URL・日付・識別子として使われる短い英数字の並びは対象外にしない: 見出し 1 語もあり得る)
const notProse = (v) => /^(\.{0,2}\/|https?:|mailto:|#|@)/.test(v) || /\.(astro|[cm]?[jt]sx?|json|css|scss|png|jpe?g|webp|avif|gif|svg|md|mdx)$/i.test(v);

/** JavaScript / TypeScript の文字列('…' と "…")。import の行やオブジェクトのキーは除く */
export function scanScript(src) {
  const str = [];
  const code = [];
  const n = src.length;
  for (let p = 0; p < n; p++) {
    const c = src[p];
    if (c === '/' && src[p + 1] === '/') { const e = src.indexOf('\n', p); p = e < 0 ? n : e; continue; }
    if (c === '/' && src[p + 1] === '*') { const e = src.indexOf('*/', p + 2); p = e < 0 ? n : e + 1; continue; }
    if (c === '`') { p++; while (p < n && src[p] !== '`') { if (src[p] === '\\') p++; p++; } continue; }
    if (c !== '"' && c !== "'") continue;
    let e = p + 1;
    let escaped = false;
    while (e < n && src[e] !== c && src[e] !== '\n') { if (src[e] === '\\') { escaped = true; e++; } e++; }
    if (src[e] === c) {
      const before = src.slice(src.lastIndexOf('\n', p) + 1, p);
      const after = /^\s*(.)/.exec(src.slice(e + 1))?.[1];
      const value = src.slice(p + 1, e);
      const skip = escaped || !value.trim() || after === ':'
        || /^\s*import\b|\bfrom\s*$|\b(import|require)\s*\(\s*$|\bas\s*$/.test(before);
      if (!skip && looksLikeColor(value)) code.push({ start: p + 1, end: e, value });
      else if (!skip && !notProse(value)) str.push({ start: p + 1, end: e, value });
    }
    p = e;
  }
  return { str, code };
}

/** JSON の値として書かれた文字列(キーは除く) */
export function scanJson(src) {
  const str = [];
  const code = [];
  for (const m of src.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    const value = m[1];
    const after = /^\s*(.)/.exec(src.slice(m.index + m[0].length))?.[1];
    if (after === ':' || value.includes('\\') || !value.trim()) continue;
    if (looksLikeColor(value)) code.push({ start: m.index + 1, end: m.index + 1 + value.length, value });
    else if (!notProse(value)) str.push({ start: m.index + 1, end: m.index + 1 + value.length, value });
  }
  return { str, code };
}

/**
 * Markdown / MDX。
 *   str   … 冒頭の設定(--- の間)で、引用符つきで書かれた値  title: 'First post'
 *   plain … 同じく、引用符なしで書かれた値                  title: First post
 *   text  … 本文の 1 行(見出しや箇条書きの記号は含めない)
 */
export function scanMarkdown(src) {
  const str = [];
  const plain = [];
  const text = [];
  let body = 0;
  const fm = /^(﻿?---[ \t]*\r?\n)([\s\S]*?\n)---[ \t]*(\r?\n|$)/.exec(src);
  if (fm) {
    body = fm[0].length;
    const base = fm[1].length;
    for (const m of fm[2].matchAll(/^([A-Za-z_][\w-]*):[ \t]+(.+?)[ \t\r]*$/gm)) {
      const raw = m[2];
      const at = base + m.index + m[0].indexOf(raw, m[1].length + 1);
      const quoted = /^(['"])(.*)\1$/.exec(raw);
      if (quoted) {
        if (quoted[2].trim() && !quoted[2].includes('\\') && !notProse(quoted[2])) str.push({ start: at + 1, end: at + 1 + quoted[2].length, value: quoted[2] });
      } else if (!/^[[{|>&*!%@`'"]/.test(raw) && !/^(true|false|null|~|-?[\d.]+)$/i.test(raw) && !/^\d{4}-\d{2}-\d{2}|^[A-Z][a-z]{2} \d{1,2},? \d{4}$/.test(raw) && !notProse(raw)) {
        plain.push({ start: at, end: at + raw.length, value: raw });
      }
    }
  }
  let fence = null;
  let pos = body;
  for (const line of src.slice(body).split('\n')) {
    const start = pos;
    pos += line.length + 1;
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (mark) { fence = fence ? (mark.startsWith(fence) ? null : fence) : mark.slice(0, 3); continue; }
    if (fence || !line.trim()) continue;
    // 本文ではない行: MDX の import / export、HTML や部品のタグ、表、区切り線、参照リンクの定義
    if (/^\s*(import|export)\s|^\s*<|^\s*\||^\s*([-*_]\s*){3,}$|^\s*\[[^\]]+\]:\s/.test(line)) continue;
    const lead = /^(\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|>\s?)*)/.exec(line)[0];
    const value = line.slice(lead.length).trimEnd();
    if (value.trim()) text.push({ start: start + lead.length, end: start + lead.length + value.length, value, tag: 'md' });
  }
  return { str, plain, text };
}

/**
 * React などの部品(.jsx / .tsx)で、タグの間にそのまま書かれた文章  <h1>こんにちは</h1>
 * プログラムの一部を文章と取り違えないよう、記号を含むものは拾わない(拾い漏らす側に倒す)。
 */
export function scanJsxText(src) {
  const text = [];
  for (const m of src.matchAll(/<([A-Za-z][\w.]*)(?:\s[^<>]*?)?>([^<>{}]+)(?=<\/?[A-Za-z>])/g)) {
    const raw = m[2];
    const core = raw.trim();
    if (!core || /[;=()[\]`\\]|\b(?:return|const|let|var|import|export|function|extends|typeof)\b/.test(core)) continue;
    if (!/[^\x00-\x7F]|[A-Za-z]{2}/.test(core)) continue;
    const start = m.index + m[0].length - raw.length + raw.indexOf(core);
    text.push({ start, end: start + core.length, value: core, tag: m[1] });
  }
  return text;
}
