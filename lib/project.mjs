// Astro プロジェクト 1 つ分の読み書き。ここだけがディスクに触る。
//
// 壊さないための決まりごと:
//   1. 書き換えるのは「読み取った位置の文字」だけ。ファイルを作り直さない
//   2. 画面が見ていた版(rev)と違っていたら書かない(誰かが先に書き換えている)
//   3. 編集中のページの外にあるファイルは、明示的に許可されたときだけ書く
//   4. .astro は書く前にプロジェクト自身の Astro コンパイラに通し、エラーが増えるなら書かない
//   5. 最初に触った時点の中身を控えておき、「保存」するまではいつでもまとめて戻せる

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  parseImports, parseComponentProps, buildPageModel, findItem, splitFrontmatter,
  applyReorder, applyProp, findStyleBlocks, findImageRefs, scanAstroEntries, isWellFormed, eachElement, parseAstro, IMAGE_EXT,
  blockSource, applyInsert, applyRemove, addImports, firstHeading, elementSpans, applyConst,
} from './astro.mjs';
import { scanCssColors, scanCssUrls, isColorValue, colorKey } from './css.mjs';
import { scanScript, scanJson, scanMarkdown, scanJsxText } from './content.mjs';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hash = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
const pad = (n) => String(n).padStart(2, '0');
const EDITABLE = /\.(astro|css|scss|pcss|less)$/; // 構造・色まで扱うファイル
const STYLE = /\.(css|scss|pcss|less)$/;
const DATA = /\.(ts|js|mjs|json|tsx|jsx)$/; // 文字列と色だけを扱うファイル(サイト名を書いた consts.ts、React の部品など)
const MARKUP = /\.(vue|svelte)$/; // Vue / Svelte の部品。文章・色・クラスだけを扱う
const CONTENT = /\.(md|mdx)$/; // 文章だけを扱うファイル(記事)
const READABLE = /\.(astro|css|scss|pcss|less|ts|js|mjs|json|tsx|jsx|vue|svelte|md|mdx)$/;

function readJsonc(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
      .replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(raw);
  } catch { return null; }
}

/** 名前の中の日付(2026-11 / 20261105 / 2026_11_05 など)を今日の日付に置き換える */
export function datedName(name, now = new Date()) {
  const y = String(now.getFullYear());
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  let out = name.replace(/(?<!\d)20\d{2}([-_.]?)(0[1-9]|1[0-2])\1(0[1-9]|[12]\d|3[01])(?!\d)/, (all, sep) => `${y}${sep}${m}${sep}${d}`);
  if (out === name) out = name.replace(/(?<!\d)20\d{2}([-_.]?)(0[1-9]|1[0-2])(?!\d)/, (all, sep) => `${y}${sep}${m}`);
  return out === name ? null : out;
}

// CSS のプロパティ名を、ふだんの言葉に置き換える(検索で「背景」などと打てるように)
function propWord(name = '') {
  if (name === 'color') return '文字の色';
  if (name.startsWith('background')) return '背景の色';
  if (/^(border|outline|column-rule)/.test(name) || name === 'stroke') return '線の色';
  if (name.includes('shadow')) return '影の色';
  return '';
}

// プロジェクトが使っている astro パッケージの package.json を探す。
// モノレポでは上のフォルダの node_modules に入っているので、上へたどる
export function findAstroPackage(root) {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'node_modules', 'astro', 'package.json');
    if (fs.existsSync(file)) return fs.realpathSync(file);
    if (path.dirname(dir) === dir) return null;
  }
}

// プロジェクトに入っている Astro コンパイラを借りる(Astro 7 は compiler-rs、それ以前は compiler)
async function loadCompiler(root) {
  const bases = [path.join(root, 'package.json')];
  const astroPkg = findAstroPackage(root);
  if (astroPkg) bases.push(astroPkg);
  for (const base of bases) {
    for (const name of ['@astrojs/compiler-rs', '@astrojs/compiler']) {
      try {
        const mod = await import(pathToFileURL(createRequire(base).resolve(name)).href);
        if (typeof mod.transform === 'function') return mod;
      } catch { /* 次の候補へ */ }
    }
  }
  return null;
}

export async function createProject(root, { dataDir = path.join(os.homedir(), '.kumikae'), compilerFrom = null } = {}) {
  root = path.resolve(root);
  const srcDir = path.join(root, 'src');
  const contentDir = path.join(srcDir, 'content');
  const pagesDir = path.join(srcDir, 'pages');
  const layoutsDir = path.join(srcDir, 'layouts');
  const publicDir = path.join(root, 'public');
  // src/pages が無くても、astro.config があれば Astro のサイト(Starlight のように記事だけでできたサイト)
  const hasConfig = fs.existsSync(root) && fs.readdirSync(root).some((n) => /^astro\.config\.(mjs|js|ts|cjs|mts)$/.test(n));
  if (!fs.existsSync(pagesDir) && !(hasConfig && fs.existsSync(srcDir))) {
    throw new HttpError(400, `${root} に src/pages が見つかりません。Astro プロジェクトのフォルダを指定してください。`);
  }

  const compiler = await loadCompiler(compilerFrom ? path.resolve(compilerFrom) : root);
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const within = (dir, abs) => { const r = path.relative(dir, abs); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
  const undoStack = [];
  const redoStack = [];
  const cache = new Map(); // abs → { stamp, props?, deps?, entries? }

  // tsconfig の paths (@/components/… など)
  const aliases = [];
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const opts = readJsonc(path.join(root, name))?.compilerOptions;
    if (!opts?.paths) continue;
    for (const [pattern, targets] of Object.entries(opts.paths)) {
      aliases.push({ prefix: pattern.replace(/\*$/, ''), targets: targets.map((t) => path.resolve(root, opts.baseUrl || '.', t.replace(/\*$/, ''))) });
    }
  }
  aliases.push({ prefix: '@/', targets: [srcDir + path.sep] }, { prefix: '~/', targets: [srcDir + path.sep] });

  function safe(relPath) {
    const abs = path.resolve(root, String(relPath || ''));
    if (!within(srcDir, abs)) throw new HttpError(400, 'src フォルダの外のファイルは編集できません');
    if (!READABLE.test(abs) || /\.d\.ts$/.test(abs)) throw new HttpError(400, 'このファイル形式は編集できません');
    if (!fs.existsSync(abs)) throw new HttpError(404, 'ファイルが見つかりません');
    return abs;
  }

  function walk(dir, test, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, test, out);
      else if (test(entry.name)) out.push(abs);
    }
    return out.sort();
  }

  // ファイルごとの解析結果は、更新時刻が変わるまで使い回す
  function cached(abs, key, make) {
    const st = fs.statSync(abs);
    const stamp = `${st.mtimeMs}:${st.size}`;
    let hit = cache.get(abs);
    if (hit?.stamp !== stamp) { hit = { stamp }; cache.set(abs, hit); }
    if (!(key in hit)) hit[key] = make(fs.readFileSync(abs, 'utf8'));
    return hit[key];
  }

  function aliasBases(fromAbs, source) {
    if (source.startsWith('.')) return [path.resolve(path.dirname(fromAbs), source)];
    return aliases.filter((a) => source.startsWith(a.prefix)).flatMap((a) => a.targets.map((t) => path.join(t, source.slice(a.prefix.length))));
  }

  const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();

  function resolveSource(fromAbs, source) {
    for (const base of aliasBases(fromAbs, source)) {
      const partial = path.join(path.dirname(base), `_${path.basename(base)}`);
      for (const candidate of [base, `${base}.astro`, `${base}.css`, `${base}.scss`, `${partial}.scss`, path.join(base, 'index.astro'), `${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}.json`, `${base}.tsx`, `${base}.jsx`, path.join(base, 'index.ts'), path.join(base, 'index.js'), path.join(base, 'index.tsx')]) {
        if (READABLE.test(candidate) && !CONTENT.test(candidate) && within(srcDir, candidate) && isFile(candidate)) return candidate;
      }
    }
    return null;
  }

  const isTemplate = (abs) => abs.endsWith('.astro') || MARKUP.test(abs);
  const cssRegions = (abs, src) => (isTemplate(abs) ? findStyleBlocks(src) : STYLE.test(abs) ? [{ start: 0, end: src.length }] : []);

  // ---- どのファイルがどのファイルを読み込んでいるか
  function directDeps(abs) {
    if (!EDITABLE.test(abs)) return []; // データやコンテンツのファイルから先はたどらない
    return cached(abs, 'deps', (src) => {
      const specs = [];
      if (abs.endsWith('.astro')) {
        const fm = splitFrontmatter(src);
        for (const m of src.slice(fm.fmStart, fm.fmEnd).matchAll(/import\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g)) specs.push(m[1]);
      }
      for (const r of cssRegions(abs, src)) {
        for (const m of src.slice(r.start, r.end).matchAll(/@(?:import|use|forward)\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)) specs.push(m[1]);
      }
      return [...new Set(specs.map((s) => resolveSource(abs, s)).filter(Boolean))];
    });
  }

  function closure(abs) {
    const seen = new Set([abs]);
    const todo = [abs];
    while (todo.length) for (const dep of directDeps(todo.pop())) if (!seen.has(dep)) { seen.add(dep); todo.push(dep); }
    return seen;
  }

  const pageFiles = () => walk(pagesDir, (n) => n.endsWith('.astro') && !n.startsWith('_'));

  function routeOf(abs) {
    const r = rel(abs).replace(/^src\/pages\//, '').replace(/\.astro$/, '');
    if (r.includes('[')) return null;
    return `/${r}`.replace(/\/index$/, '/');
  }

  // ファイル → それを使っているページ
  let usageCache = null;
  function usage(abs) {
    if (!usageCache || Date.now() - usageCache.at > 1500) {
      const map = new Map();
      for (const page of pageFiles()) for (const dep of closure(page)) (map.get(dep) || map.set(dep, []).get(dep)).push(routeOf(page) || rel(page));
      usageCache = { at: Date.now(), map };
    }
    const pages = usageCache.map.get(abs) || [];
    return { count: pages.length, pages: pages.slice(0, 8) };
  }

  // ---- 「このページだけ」の範囲。
  // 2026-11/index.astro のようにフォルダで 1 ページになっていれば、そのフォルダ全体(CSS・画像ごと)。
  // そうでなければ、そのファイル 1 つ。
  function unitOf(abs) {
    const dir = path.dirname(abs);
    if (within(pagesDir, abs) && path.basename(abs) === 'index.astro' && dir !== pagesDir) {
      const otherPages = walk(dir, (n) => /\.(astro|md|mdx|html)$/.test(n)).filter((f) => f !== abs);
      if (!otherPages.length) return { kind: 'folder', path: dir };
    }
    return { kind: 'file', path: abs };
  }

  function inUnit(pageAbs, abs) {
    const unit = unitOf(pageAbs);
    return unit.kind === 'folder' ? within(unit.path, abs) : abs === pageAbs;
  }

  // このページだけ / コンテンツ(記事など。そのコンテンツ自身にしか影響しない) / 共通
  const scopeOf = (pageAbs, abs) => (pageAbs && inUnit(pageAbs, abs) ? 'page' : within(contentDir, abs) ? 'content' : 'shared');

  function guard(abs, page, allowShared) {
    if (allowShared === true) return;
    if (within(contentDir, abs)) return;
    if (page && inUnit(safe(page), abs)) return;
    throw new HttpError(403, 'ほかのページでも使われているファイルです。「共通の色も変更できるようにする」をオンにしてから変更してください');
  }

  // ---- 色・クラスの在りか
  function scanEntries(abs, src) {
    const css = cssRegions(abs, src).flatMap((r) => scanCssColors(src, r.start, r.end)).map((c) => ({ ...c, start: c.valueStart, end: c.valueEnd }));
    const extra = isTemplate(abs) ? scanAstroEntries(src)
      : CONTENT.test(abs) ? scanMarkdown(src)
        : DATA.test(abs) ? (abs.endsWith('.json') ? scanJson(src) : /\.[jt]sx$/.test(abs) ? { ...scanScript(src), text: scanJsxText(src) } : scanScript(src))
          : {};
    return {
      css, attr: extra.attr || [], code: extra.code || [], class: extra.cls || [],
      text: extra.text || [], str: extra.str || [], ptext: extra.ptext || [], plain: extra.plain || [],
    };
  }

  const describe = (e) => ({
    colors: [
      ...e.css.map((c, i) => ({ id: `css:${i}`, kind: 'css', value: c.value, name: c.name, selector: c.selector, label: c.label })),
      ...e.attr.map((a, i) => ({ id: `attr:${i}`, kind: 'attr', value: a.value, tag: a.tag, attr: a.attr, onBlock: a.component && !a.embedded, el: a.el })),
      ...e.code.map((c, i) => ({ id: `code:${i}`, kind: 'code', value: c.value, snippet: c.snippet })),
    ],
    classes: e.class.map((c, i) => ({ id: `class:${i}`, tag: c.tag, value: c.value })),
    // 文章: テンプレートに書かれた文字 / プログラム内の文字列 / 部品に渡している文字
    texts: [
      ...e.text.map((t, i) => ({ id: `text:${i}`, kind: 'text', value: t.value, tag: t.tag })),
      ...e.str.map((t, i) => ({ id: `str:${i}`, kind: 'str', value: t.value, tag: t.tag, attr: t.attr, el: t.el })),
      ...e.ptext.map((t, i) => ({ id: `ptext:${i}`, kind: 'ptext', value: t.value, tag: t.tag, attr: t.attr })),
      ...e.plain.map((t, i) => ({ id: `plain:${i}`, kind: 'plain', value: t.value })),
    ],
  });

  function resolveAsset(fromAbs, spec) {
    if (/^([a-z]+:)?\/\//i.test(spec) || spec.startsWith('data:')) return null;
    const candidates = spec.startsWith('/') ? [path.join(publicDir, spec)] : aliasBases(fromAbs, spec);
    return candidates.find((c) => within(root, c) && isFile(c)) || null;
  }

  function imageRefs(abs, src) {
    const refs = abs.endsWith('.astro') ? findImageRefs(src) : [];
    for (const r of cssRegions(abs, src)) refs.push(...scanCssUrls(src, r.start, r.end).filter((u) => IMAGE_EXT.test(u.spec)));
    return refs.map((r) => ({ ...r, target: resolveAsset(abs, r.spec) })).filter((r) => r.target);
  }

  function modelOf(abs, src) {
    const imports = parseImports(src);
    return buildPageModel(src, (name) => {
      const imp = imports[name];
      const file = imp && resolveSource(abs, imp.source);
      if (!file || !file.endsWith('.astro')) return null;
      return { file: rel(file), props: cached(file, 'props', parseComponentProps), heading: cached(file, 'heading', firstHeading) };
    });
  }

  async function errorCount(abs, src) {
    if (!compiler || !abs.endsWith('.astro')) return 0;
    try {
      const result = await compiler.transform(src, { filename: abs });
      return (result.diagnostics || []).filter((d) => d.severity === 'error' || d.severity === 1).length;
    } catch { return Infinity; }
  }

  // 構造を変える操作(並べ替え・追加・削除)をしてよいファイルか。
  // 自前の読み取りが、プロジェクトの Astro コンパイラの読み取りと 1 つでも食い違えば不可とする。
  const structureCache = new Map(); // 内容のハッシュ → 結果
  async function structureOk(src) {
    const key = hash(src);
    if (!structureCache.has(key)) {
      if (structureCache.size > 400) structureCache.clear();
      structureCache.set(key, await compareStructure(src));
    }
    return structureCache.get(key);
  }

  async function compareStructure(src) {
    if (!isWellFormed(src)) return false;
    if (typeof compiler?.parse !== 'function') return true;
    try {
      const { ast } = await compiler.parse(src, { position: true });
      if (ast?.type === 'AstroRoot') {
        // Astro 7 (compiler-rs): タグの開始位置と終了位置がすべて一致すること
        const official = new Set();
        (function walk(n) {
          if (!n || typeof n !== 'object') return;
          if (Array.isArray(n)) { n.forEach(walk); return; }
          if (n.type === 'JSXElement' || n.type === 'JSXFragment') official.add(`${n.start}-${n.end}`);
          for (const key in n) if (key !== 'type') walk(n[key]);
        })(ast.body);
        return elementSpans(src).every((span) => official.has(span));
      }
      if (ast?.type !== 'root') return true; // 位置を返さないコンパイラ
      // Astro 6 以前 (@astrojs/compiler): 終了位置は当てにならないので、タグの名前と開始位置を突き合わせる。
      // 位置は UTF-8 のバイト数で、<meta> のような閉じないタグでは 1 つずれる。位置の無いタグ(<html> など)もある
      const placed = new Map(); // 名前 → [開始位置(バイト)]
      const loose = new Map(); // 名前 → 位置の無いタグの数
      (function walk(n) {
        if (!n) return;
        if (n.type === 'element' || n.type === 'component' || n.type === 'custom-element' || n.type === 'fragment') {
          const at = n.position?.start?.offset;
          if (typeof at === 'number') (placed.get(n.name) || placed.set(n.name, []).get(n.name)).push(at);
          else loose.set(n.name, (loose.get(n.name) || 0) + 1);
        }
        (n.children || []).forEach(walk);
      })(ast);
      const bytes = new Uint32Array(src.length + 1);
      for (let i = 0, b = 0; i < src.length; i++) {
        const c = src.charCodeAt(i);
        b += c < 0x80 ? 1 : c < 0x800 ? 2 : (c >= 0xd800 && c <= 0xdfff) ? 2 : 3;
        bytes[i + 1] = b;
      }
      let ok = true;
      eachElement(parseAstro(src).root, (el) => {
        // <>…</> は名前が空。位置は 1 つ手前を指す
        const list = placed.get(el.name) || [];
        const k = list.findIndex((at) => Math.abs(at - bytes[el.start]) <= 1);
        if (k >= 0) { list.splice(k, 1); return; }
        const left = loose.get(el.name) || 0;
        if (left > 0) loose.set(el.name, left - 1); else ok = false;
      });
      return ok;
    } catch { return false; }
  }

  // [slug].astro のように 1 つのファイルが複数の URL になるページの、URL の形(正規表現)
  function patternOf(abs) {
    const r = rel(abs).replace(/^src\/pages\//, '').replace(/\.astro$/, '').replace(/(^|\/)index$/, '');
    if (!r.includes('[')) return null;
    const esc = (t) => t.replace(/[.*+?^${}()|\\]/g, '\\$&');
    const parts = r.split('/').map((seg) => (/^\[\.\.\.[^\]]+\]$/.test(seg)
      ? '(?:/.+)?'
      : `/${seg.split(/(\[[^\]]+\])/).map((t) => (t.startsWith('[') ? '[^/]+' : esc(t))).join('')}`));
    return `^${parts.join('')}/?$`;
  }

  function listFiles() {
    const item = (abs, kind) => {
      const src = fs.readFileSync(abs, 'utf8');
      const title = /<title>([^<{]+)<\/title>/.exec(src)?.[1] ?? /\btitle=(["'])([^"']+)\1/.exec(src)?.[2] ?? null;
      return { file: rel(abs), kind, route: kind === 'page' ? routeOf(abs) : null, pattern: kind === 'page' ? patternOf(abs) : null, title: title?.trim() || null };
    };
    const list = [
      ...pageFiles().map((f) => item(f, 'page')),
      ...walk(layoutsDir, (n) => n.endsWith('.astro')).map((f) => item(f, 'layout')),
    ];
    // .astro のページが 1 つも無いサイト(記事だけでできたサイト)は、サイト全体を 1 つの対象として扱う
    return list.length ? list : [{ file: null, kind: 'site', route: '/', pattern: null, title: null }];
  }

  async function readPage(relPath) {
    const abs = safe(relPath);
    const src = fs.readFileSync(abs, 'utf8');
    const unit = unitOf(abs);
    const unitFiles = unit.kind === 'folder' ? walk(unit.path, (n) => READABLE.test(n) && !/\.d\.ts$/.test(n)) : [abs];
    const files = [...new Set([abs, ...unitFiles, ...closure(abs)])];
    const wellFormed = await structureOk(src);
    const errors = await errorCount(abs, src);

    return {
      file: rel(abs),
      rev: hash(src),
      // 読み違えている可能性があるファイルでは、並べ替えを出さない
      groups: wellFormed && errors === 0 ? modelOf(abs, src) : [],
      caution: errors > 0
        ? 'このファイルにはいま Astro のエラーがあります。直るまで、並べ替えはできません。'
        : wellFormed ? null : 'このファイルは特殊な書き方をしているため、並べ替えはできません。色と画像は変更できます。',
      unit: { kind: unit.kind, path: rel(unit.path) },
      images: unitFiles.flatMap((file) => {
        const text = fs.readFileSync(file, 'utf8');
        return imageRefs(file, text).map((r, index) => ({
          file: rel(file), index, spec: r.spec, ext: path.extname(r.target).toLowerCase(),
          inUnit: unit.kind === 'folder' && within(unit.path, r.target),
        }));
      }),
      styles: files.map((file) => {
        const text = fs.readFileSync(file, 'utf8');
        return {
          file: rel(file),
          abs: file.split(path.sep).join('/'),
          rev: hash(text),
          scope: scopeOf(abs, file),
          role: !file.endsWith('.astro') ? 'css' : within(layoutsDir, file) ? 'layout' : file === abs ? 'page' : 'component',
          usedBy: usage(file),
          ...describe(scanEntries(file, text)),
        };
      }),
    };
  }

  // ---- 検索。色コード(書き方が違っても同じ色なら一致)か、名前・クラス名・場所で探す
  function search({ q, page }) {
    const query = String(q || '').trim();
    if (query.length < 2) return { groups: [], total: 0, truncated: false };
    const key = colorKey(query);
    const needle = query.toLowerCase();
    const pageAbs = page ? safe(page) : null;
    const near = pageAbs ? closure(pageAbs) : new Set();
    const groups = [];
    let total = 0;

    for (const abs of walk(srcDir, (n) => READABLE.test(n) && !/\.d\.ts$/.test(n))) {
      if (total >= 300) break;
      const entries = describe(cached(abs, 'entries', (src) => scanEntries(abs, src)));
      const colors = entries.colors.filter((c) => (key
        ? colorKey(c.value) === key
        : [c.value, c.name, propWord(c.name), c.selector, c.label, c.tag, c.attr, c.snippet].filter(Boolean).join(' ').toLowerCase().includes(needle)));
      const classes = key ? [] : entries.classes.filter((c) => c.value.toLowerCase().includes(needle));
      const texts = key ? [] : entries.texts.filter((t) => t.value.toLowerCase().includes(needle));
      if (!colors.length && !classes.length && !texts.length) continue;
      total += colors.length + classes.length + texts.length;
      groups.push({
        file: rel(abs),
        rev: hash(fs.readFileSync(abs, 'utf8')),
        scope: scopeOf(pageAbs, abs),
        rank: pageAbs && inUnit(pageAbs, abs) ? 0 : near.has(abs) ? 1 : 2,
        usedBy: usage(abs),
        colors,
        classes,
        texts,
      });
    }
    groups.sort((a, b) => a.rank - b.rank);
    return { groups, total, truncated: total >= 300 };
  }

  // ---- 保存前の状態。最初に触った時点の中身を、ツール側のフォルダ(プロジェクトの外)に控える
  const sessionFile = path.join(dataDir, 'sessions', `${hash(root)}.json`);
  const baseline = new Map(); // abs → Buffer | null(もともと無かった)
  try {
    const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    for (const [file, data] of Object.entries(stored.files)) baseline.set(path.resolve(root, file), data === null ? null : Buffer.from(data, 'base64'));
  } catch { /* 控えなし */ }

  function persist() {
    if (!baseline.size) { fs.rmSync(sessionFile, { force: true }); return; }
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const files = {};
    for (const [abs, data] of baseline) files[rel(abs)] = data === null ? null : data.toString('base64');
    fs.writeFileSync(sessionFile, JSON.stringify({ root, files }));
  }

  function touch(abs) {
    if (baseline.has(abs)) return;
    if ([...baseline].some(([p, data]) => data === null && within(p, abs))) return; // 追加したフォルダの中
    baseline.set(abs, isFile(abs) ? fs.readFileSync(abs) : null);
    persist();
  }

  function changes() {
    const out = [];
    for (const [abs, data] of baseline) {
      const exists = fs.existsSync(abs);
      if (data === null && !exists) continue;
      if (data !== null && exists && fs.readFileSync(abs).equals(data)) continue;
      const folder = exists && fs.statSync(abs).isDirectory();
      out.push({
        file: rel(abs) + (folder ? '/' : ''),
        status: data === null ? 'added' : exists ? 'changed' : 'removed',
        usedBy: exists && !folder && READABLE.test(abs) && within(srcDir, abs) ? usage(abs) : null,
      });
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }

  const history = () => ({
    undo: undoStack.at(-1)?.label ?? null,
    redo: redoStack.at(-1)?.label ?? null,
    dirty: changes().length,
  });

  function save() {
    baseline.clear();
    persist();
    return { history: history() };
  }

  function discard() {
    for (const [abs, data] of baseline) {
      if (data === null) fs.rmSync(abs, { recursive: true, force: true });
      else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, data); }
    }
    baseline.clear();
    undoStack.length = 0;
    redoStack.length = 0;
    usageCache = null;
    persist();
    return { history: history() };
  }

  // ---- 書き込み
  let lock = Promise.resolve();
  const exclusive = (fn) => (...args) => (lock = lock.then(() => fn(...args), () => fn(...args)));

  // 自前の読み取りで見た、タグの並び(名前の列)
  const tagNames = (src) => { const names = []; eachElement(parseAstro(src).root, (el) => names.push(el.name)); return names.join(' '); };

  async function mutate(relPath, rev, { label, coalesce = null, batch = null, page, allowShared, structural = false }, fn) {
    const abs = safe(relPath);
    guard(abs, page, allowShared);
    const before = fs.readFileSync(abs, 'utf8');
    if (hash(before) !== rev) throw new HttpError(409, 'ファイルが別の場所で変更されています');
    const result = await fn(before, abs);
    const { after, asset = null } = typeof result === 'string' ? { after: result } : result;
    if (after !== before) {
      const broken = new HttpError(422, '書き換えた結果が Astro のファイルとして正しく読めなかったため、変更しませんでした。この部分はコーダーに確認してください');
      if ((await errorCount(abs, after)) > (await errorCount(abs, before))) throw broken;
      if (abs.endsWith('.astro')) {
        // コンパイラが見逃す壊れ方(古い Astro は閉じ忘れを通す)に備えて、自前の読み取りでも確かめる
        if (structural ? !(await structureOk(after)) : (tagNames(after) !== tagNames(before) || (isWellFormed(before) && !isWellFormed(after)))) throw broken;
      }
      if (asset) { touch(asset.path); fs.writeFileSync(asset.path, asset.data); }
      touch(abs);
      fs.writeFileSync(abs, after);
      redoStack.length = 0;
      // 色をドラッグで選んでいる間の連続した書き込みは、履歴の上では 1 回にまとめる
      let merged = false;
      for (let k = undoStack.length - 1; coalesce && k >= 0; k--) {
        const e = undoStack[k];
        if (e.coalesce === coalesce && e.file === abs && e.after === before) { e.after = after; merged = true; break; }
        if (!batch || e.batch !== batch) break;
      }
      if (!merged) undoStack.push({ file: abs, before, after, label, coalesce, batch, asset });
      if (undoStack.length > 200) undoStack.shift();
    }
    return { file: rel(abs), rev: hash(after), history: history() };
  }

  // 1 回の操作で複数ファイルを書き換えたもの(batch が同じ)は、まとめて戻す
  function step(from, to, pick, put) {
    if (!from.length) throw new HttpError(400, 'これ以上戻せません');
    const batch = from.at(-1).batch;
    let last;
    do {
      const entry = from.pop();
      const current = !fs.existsSync(entry.file) ? null : entry.binary ? fs.readFileSync(entry.file) : fs.readFileSync(entry.file, 'utf8');
      const same = entry.binary ? current?.equals(entry[pick]) : current === entry[pick];
      if (!same) {
        undoStack.length = 0;
        redoStack.length = 0;
        throw new HttpError(409, 'ファイルが別の場所で変更されたため、履歴を使えなくなりました');
      }
      if (entry.asset) {
        // 差し替えで追加した画像は、戻すときに消し、やり直すときに書き戻す
        touch(entry.asset.path);
        if (put === 'before') fs.rmSync(entry.asset.path, { force: true });
        else fs.writeFileSync(entry.asset.path, entry.asset.data);
      }
      touch(entry.file);
      fs.writeFileSync(entry.file, entry[put]);
      to.push(entry);
      last = entry;
    } while (batch && from.at(-1)?.batch === batch);
    return { file: rel(last.file), rev: last.binary ? null : hash(last[put]), history: history() };
  }

  function checkColor(value) {
    const v = typeof value === 'string' ? value.trim() : '';
    // 名前の色(red など)は、他の値と並んでいると色として読み直せなくなるので受け付けない
    const shaped = /^#[0-9a-f]{3,8}$/i.test(v) || /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^()]*\)$/i.test(v);
    if (!shaped || !isColorValue(v) || v.length > 120) throw new HttpError(400, '色は #1f4e79 や rgb(31 78 121) の形で入力してください');
    return v;
  }

  function checkClass(value, quote) {
    const v = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : null;
    if (v === null || v.length > 2000 || /[<>{}`\\\n\r]/.test(v) || v.includes(quote)) throw new HttpError(400, 'クラス名に使えない文字が含まれています');
    return v;
  }

  async function mustBeStructured(src) {
    if (!(await structureOk(src))) throw new HttpError(409, 'このファイルは特殊な書き方をしているため、ブロックの並べ替え・追加・削除はできません');
  }

  function checkText(kind, value, quote) {
    const v = typeof value === 'string' ? value.replace(/\s*[\r\n]+\s*/g, ' ').trim() : '';
    if (!v || v.length > 2000) throw new HttpError(400, '文章が空か、長すぎます');
    if (/[<>{}`\\]/.test(v)) throw new HttpError(400, '文章には < > { } ` \\ の記号は使えません');
    if ((kind === 'str' || kind === 'ptext') && v.includes(quote)) throw new HttpError(400, `この場所の文章には ${quote} の記号は使えません`);
    // 記事の設定欄に引用符なしで書かれた値は、設定の書式を壊す書き方を受け付けない
    if (kind === 'plain' && (/: |:$| #|^[-?[\]|>&*!%@'"]/.test(v))) throw new HttpError(400, 'この場所の文章には、「: 」や「 #」、先頭の記号は使えません');
    return v;
  }

  // ---- 部品(ブロックとして置ける .astro)と、サイトの中での使われ方
  async function listParts() {
    const usages = new Map(); // 部品ファイル → [{ page, where, id, label, dynamic }]
    for (const page of pageFiles()) {
      const src = fs.readFileSync(page, 'utf8');
      if (!(await structureOk(src))) continue;
      (function collect(groups) {
        for (const g of groups) for (const item of g.items) {
          if (item.file) (usages.get(item.file) || usages.set(item.file, []).get(item.file)).push({ page: rel(page), where: routeOf(page) || rel(page), id: item.id, label: item.label, dynamic: item.dynamic });
          collect(item.groups);
        }
      })(modelOf(page, src));
    }
    return walk(srcDir, (n) => n.endsWith('.astro'))
      .filter((abs) => !within(pagesDir, abs) && !within(layoutsDir, abs))
      .map((abs) => {
        const props = cached(abs, 'props', parseComponentProps);
        const required = props.filter((p) => !p.optional && p.default == null && p.name !== 'class').map((p) => p.name);
        const used = usages.get(rel(abs)) || [];
        return {
          component: rel(abs),
          name: path.basename(abs, '.astro'),
          required,
          usedIn: [...new Set(used.map((u) => u.where))],
          // そのまま持ってこられる使用例(プログラムに依存していないもの)
          usages: used.filter((u) => !u.dynamic),
        };
      });
  }

  const relSpec = (fromAbs, targetAbs) => {
    const r = path.relative(path.dirname(fromAbs), targetAbs).split(path.sep).join('/');
    return r.startsWith('.') ? r : `./${r}`;
  };

  // ---- 複製
  function duplicateInfo(relPath) {
    const abs = safe(relPath);
    if (!within(pagesDir, abs)) throw new HttpError(400, '複製できるのはページだけです');
    const unit = unitOf(abs);
    const current = unit.kind === 'folder' ? path.basename(unit.path) : path.basename(abs, '.astro');
    const parent = path.dirname(unit.path);
    const taken = (name) => fs.existsSync(path.join(parent, unit.kind === 'folder' ? name : `${name}.astro`));
    let suggestion = datedName(current) ?? `${current}-copy`;
    if (taken(suggestion)) {
      let n = 2;
      while (taken(`${suggestion}-${n}`)) n++;
      suggestion = `${suggestion}-${n}`;
    }
    return { kind: unit.kind, from: rel(unit.path), parent: rel(parent), current, suggestion };
  }

  function duplicate({ file, name }) {
    const info = duplicateInfo(file);
    const clean = String(name || '').trim().replace(/\.astro$/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(clean)) throw new HttpError(400, '名前には半角の英数字と - _ . だけが使えます');
    const from = path.resolve(root, info.from);
    const dest = path.join(path.dirname(from), info.kind === 'folder' ? clean : `${clean}.astro`);
    if (fs.existsSync(dest)) throw new HttpError(400, '同じ名前のページがすでにあります');
    touch(dest);
    fs.cpSync(from, dest, { recursive: true, errorOnExist: true, force: false });
    usageCache = null;
    return { file: rel(info.kind === 'folder' ? path.join(dest, 'index.astro') : dest), history: history() };
  }

  return {
    root,
    name: readJsonc(path.join(root, 'package.json'))?.name || path.basename(root),
    validates: !!compiler,
    listFiles,
    listParts,
    // 総当たりの確認(ファイルには書かない)。読み取ったすべての色・文章・クラス・ブロックについて、
    // 書き換えた結果が (1) 狙った場所だけ変わり (2) Astro として読めて (3) もう一度読んでも同じ数だけ見つかる ことを確かめる
    async stress() {
      const failures = [];
      let checks = 0;
      const files = walk(srcDir, (n) => READABLE.test(n) && !/\.d\.ts$/.test(n));
      for (const abs of files) {
        const src = fs.readFileSync(abs, 'utf8');
        const base = await errorCount(abs, src);
        const fail = (kind, detail) => failures.push({ file: rel(abs), kind, detail });
        const entries = scanEntries(abs, src);
        const SAMPLE = { css: '#123abc', attr: '#123abc', code: '#123abc', class: null, text: 'テスト', str: 'テスト', ptext: 'テスト', plain: 'テスト' };
        for (const kind of Object.keys(SAMPLE)) {
          for (let i = 0; i < entries[kind].length; i++) {
            const t = entries[kind][i];
            checks++;
            if (src.slice(t.start, t.end) !== t.value) { fail(kind, `位置がずれている: ${t.value}`); continue; }
            const value = SAMPLE[kind] ?? `${t.value} x-test`;
            const out = src.slice(0, t.start) + value + src.slice(t.end);
            if ((await errorCount(abs, out)) > base) { fail(kind, `書き換えるとエラーになる: ${t.value}`); continue; }
            const again = scanEntries(abs, out)[kind];
            if (again.length !== entries[kind].length || again[i]?.value !== value) fail(kind, `書き換えたあと読み直せない: ${t.value}`);
          }
        }
        if (!abs.endsWith('.astro') || !(await structureOk(src)) || base > 0) continue;
        const flat = (list, out = []) => { for (const g of list) { out.push(g); for (const item of g.items) flat(item.groups, out); } return out; };
        const groups = flat(modelOf(abs, src));
        for (const g of groups) {
          const ids = g.items.map((i) => i.id);
          try {
            if (ids.length > 1) {
              checks++;
              const flipped = applyReorder(src, g.id, [...ids].reverse());
              if ((await errorCount(abs, flipped)) > 0) fail('reorder', `並べ替えるとエラーになる: ${g.id}`);
              // 見出しコメントがブロックと一緒に動くと、ブロックの番号は変わる。画面と同じく、読み直した番号で戻す
              const moved = flat(modelOf(abs, flipped)).find((x) => x.id === g.id);
              const back = moved ? applyReorder(flipped, g.id, moved.items.map((i) => i.id).reverse()) : null;
              if (back !== src) fail('reorder', `並べ替えて戻しても元に戻らない: ${g.id}`);
              if (!(await structureOk(flipped))) fail('reorder', `並べ替えた結果が Astro の読み取りと合わない: ${g.id}`);
            }
            for (const id of ids) {
              checks++;
              if ((await errorCount(abs, applyRemove(src, id))) > 0) fail('remove', `削除するとエラーになる: ${id}`);
            }
            checks++;
            const copy = blockSource(src, ids[0]);
            if ((await errorCount(abs, applyInsert(src, ids.at(-1), 'after', copy.text))) > 0) fail('insert', `追加するとエラーになる: ${ids[0]}`);
          } catch (e) { fail('structure', e.message); }
        }
      }
      return { files: files.length, checks, failures };
    },

    // 各 .astro がどこまで対応できるかの一覧
    async report() {
      const out = [];
      for (const abs of walk(srcDir, (n) => n.endsWith('.astro'))) {
        const src = fs.readFileSync(abs, 'utf8');
        const e = scanEntries(abs, src);
        out.push({
          file: rel(abs),
          errors: await errorCount(abs, src),
          structure: await structureOk(src),
          blocks: (await structureOk(src)) ? (function count(groups) { return groups.reduce((n, g) => n + g.items.length + g.items.reduce((m, i) => m + count(i.groups), 0), 0); })(modelOf(abs, src)) : 0,
          colors: e.css.length + e.attr.length + e.code.length,
          texts: e.text.length + e.str.length + e.ptext.length,
          images: imageRefs(abs, src).length,
        });
      }
      return { compiler: !!compiler, files: out };
    },
    readPage,
    search,
    changes,
    history,
    duplicateInfo,
    save: exclusive(save),
    discard: exclusive(discard),
    duplicate: exclusive(duplicate),

    reorder: exclusive(({ file, rev, group, order }) => {
      if (!Array.isArray(order) || typeof group !== 'string') throw new HttpError(400, 'リクエストが正しくありません');
      return mutate(file, rev, { label: 'ブロックの並べ替え', page: file, structural: true }, async (src) => {
        await mustBeStructured(src);
        try { return applyReorder(src, group, order.map(String)); } catch (e) { throw new HttpError(409, e.message); }
      });
    }),

    // ブロックを足す。source = { page, id }(ほかのページの使用例をそのまま持ってくる) か { component }(初期状態で置く)
    addBlock: exclusive(({ file, rev, at, source }) => {
      if (!at || typeof at.id !== 'string' || !['before', 'after'].includes(at.where) || !source) throw new HttpError(400, 'リクエストが正しくありません');
      return mutate(file, rev, { label: 'ブロックの追加', page: file, structural: true }, async (src, abs) => {
        await mustBeStructured(src);
        let text;
        const needed = []; // { name, target }
        if (source.page) {
          const fromAbs = safe(source.page);
          const fromSrc = fs.readFileSync(fromAbs, 'utf8');
          await mustBeStructured(fromSrc);
          let block;
          try { block = blockSource(fromSrc, String(source.id)); } catch (e) { throw new HttpError(409, e.message); }
          if (block.dynamic) throw new HttpError(400, 'このブロックは元のページのプログラムに依存しているため、持ってこられません');
          const imports = parseImports(fromSrc);
          for (const name of block.components) {
            const imp = imports[name];
            const target = imp?.imported === 'default' ? resolveSource(fromAbs, imp.source) : null;
            if (!target) throw new HttpError(400, `部品「${name}」の読み込み元が分からないため、持ってこられません`);
            needed.push({ name, target });
          }
          text = block.text;
        } else {
          const target = safe(source.component);
          const name = path.basename(target, '.astro');
          if (!target.endsWith('.astro') || within(pagesDir, target) || !/^[A-Z][A-Za-z0-9_$]*$/.test(name)) throw new HttpError(400, 'この部品はブロックとして置けません');
          needed.push({ name, target });
          text = `<${name} />`;
        }
        const mine = parseImports(src);
        const add = [];
        for (const n of needed) {
          const existing = mine[n.name];
          if (!existing) { add.push({ name: n.name, spec: relSpec(abs, n.target) }); continue; }
          if (resolveSource(abs, existing.source) !== n.target) throw new HttpError(400, `「${n.name}」という名前は、このページでは別の部品に使われています。コーダーに確認してください`);
        }
        try { return addImports(applyInsert(src, at.id, at.where, text), add); } catch (e) { throw new HttpError(409, e.message); }
      });
    }),

    removeBlock: exclusive(({ file, rev, item }) => mutate(file, rev, { label: 'ブロックの削除', page: file, structural: true }, async (src) => {
      await mustBeStructured(src);
      try { return applyRemove(src, String(item)); } catch (e) { throw new HttpError(409, e.message); }
    })),

    setProp: exclusive(({ file, rev, item, prop, value, coalesce }) => mutate(file, rev, { label: 'ブロックの設定の変更', coalesce, page: file }, (src, abs) => {
      const target = findItem(modelOf(abs, src), String(item));
      const def = target?.props.find((p) => p.name === prop);
      if (!def) throw new HttpError(409, 'ブロックの構成が変わっています');
      if (!def.editable) throw new HttpError(400, 'この値はプログラムで決まっているため変更できません');
      if (value === null) {
        if (def.via) throw new HttpError(400, 'この値は既定に戻せません');
        return applyProp(src, target.id, prop, null);
      }
      const v = typeof value === 'string' ? value.trim() : '';
      if (!v || v.length > 120) throw new HttpError(400, '値が正しくありません');
      if (def.type === 'enum' && !def.options.includes(v)) throw new HttpError(400, '選べない値です');
      if (def.type === 'color' && !isColorValue(v) && !/^var\(--[\w-]+\)$/.test(v)) throw new HttpError(400, '色として読み取れない値です');
      // 変数で渡している値は、--- の中の定義元を書き換える
      try { return def.via ? applyConst(src, def.via, v) : applyProp(src, target.id, prop, v); } catch (e) { throw new HttpError(400, e.message); }
    })),

    // 色・クラスの書き換え。id は readPage / search が返したもの。old が今の値と違えば書かない
    edit: exclusive(({ file, rev, page, allowShared, edits, coalesce, batch }) => {
      if (!Array.isArray(edits) || !edits.length || edits.length > 300) throw new HttpError(400, 'リクエストが正しくありません');
      const abs = safe(file);
      const kinds = edits.map((e) => String(e.id).split(':')[0]);
      const label = kinds.includes('class') ? 'クラスの変更'
        : kinds.some((k) => ['text', 'str', 'ptext', 'plain'].includes(k)) ? '文章の変更'
          : page && inUnit(safe(page), abs) ? 'このページの色の変更' : '共通の色の変更';
      return mutate(file, rev, { label, coalesce, batch, page, allowShared }, (src) => {
        const entries = scanEntries(abs, src);
        const seen = new Set();
        const targets = edits.map((e) => {
          const [kind, index] = String(e.id).split(':');
          const target = Object.hasOwn(entries, kind) ? entries[kind][Number(index)] : null;
          if (!target || target.value !== e.old || seen.has(e.id)) throw new HttpError(409, 'ファイルの内容が変わっています');
          seen.add(e.id);
          const quote = src[target.start - 1];
          const value = kind === 'class' ? checkClass(e.value, quote)
            : ['text', 'str', 'ptext', 'plain'].includes(kind) ? checkText(kind, e.value, quote)
              : checkColor(e.value);
          return { target, value };
        });
        let out = src;
        for (const { target, value } of targets.sort((a, b) => b.target.start - a.target.start)) {
          // 読み取った位置にある文字が、変える前の値そのものであることを確かめてから差し替える
          if (!Number.isInteger(target.start) || src.slice(target.start, target.end) !== target.value) throw new HttpError(409, 'ファイルの内容が変わっています');
          out = out.slice(0, target.start) + value + out.slice(target.end);
        }
        if (out.length !== src.length + targets.reduce((n, t) => n + t.value.length - t.target.value.length, 0)) throw new HttpError(500, '書き換えを中止しました');
        return out;
      });
    }),

    imageFile({ file, index }) {
      const abs = safe(file);
      const ref = imageRefs(abs, fs.readFileSync(abs, 'utf8'))[Number(index)];
      if (!ref) throw new HttpError(404, '画像が見つかりません');
      return ref.target;
    },

    // 画像の上書き。ファイル名はそのままで中身だけを入れ替える(ソースは書き換えない)。
    overwriteImage: exclusive(({ file, rev, index, name, page, allowShared }, data) => {
      if (!data.length) throw new HttpError(400, '画像が空です');
      const abs = safe(file);
      const src = fs.readFileSync(abs, 'utf8');
      if (hash(src) !== rev) throw new HttpError(409, 'ファイルが別の場所で変更されています');
      const ref = imageRefs(abs, src)[Number(index)];
      if (!ref) throw new HttpError(409, '画像の指定が変わっています');
      const unit = page ? unitOf(safe(page)) : null;
      if (allowShared !== true && !(unit?.kind === 'folder' && within(unit.path, ref.target))) {
        throw new HttpError(403, 'ほかのページでも使われている可能性がある画像です。「共通の色も変更できるようにする」をオンにするか、「別名で差し替える」を使ってください');
      }
      const kind = (f) => path.extname(String(f)).toLowerCase().replace('.jpeg', '.jpg');
      if (kind(name) !== kind(ref.target)) {
        throw new HttpError(400, `上書きできるのは同じ形式（${kind(ref.target)}）の画像だけです。別の形式の画像は「別名で差し替える」を使ってください`);
      }
      const before = fs.readFileSync(ref.target);
      if (!before.equals(data)) {
        touch(ref.target);
        fs.writeFileSync(ref.target, data);
        redoStack.length = 0;
        undoStack.push({ file: ref.target, before, after: data, label: '画像の上書き', binary: true });
        if (undoStack.length > 200) undoStack.shift();
      }
      return { file: rel(abs), rev, history: history() };
    }),

    // 別名で差し替える。元の画像には触れず、同じ場所に新しいファイルとして保存して参照先だけを書き換える。
    replaceImage: exclusive(({ file, rev, index, name, page, allowShared }, data) => {
      if (!IMAGE_EXT.test(String(name))) throw new HttpError(400, '画像ファイル（png / jpg / webp / avif / gif / svg）を選んでください');
      if (!data.length) throw new HttpError(400, '画像が空です');
      return mutate(file, rev, { label: '画像の差し替え', page, allowShared }, (src, abs) => {
        const ref = imageRefs(abs, src)[Number(index)];
        if (!ref) throw new HttpError(409, '画像の指定が変わっています');
        const ext = path.extname(name).toLowerCase();
        const base = path.basename(name, path.extname(name)).normalize('NFKC').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'image';
        const dir = path.dirname(ref.target);
        let fileName = `${base}${ext}`;
        for (let n = 2; fs.existsSync(path.join(dir, fileName)); n++) fileName = `${base}-${n}${ext}`;
        const spec = ref.spec.slice(0, ref.spec.lastIndexOf('/') + 1) + fileName;
        return { after: src.slice(0, ref.start) + spec + src.slice(ref.end), asset: { path: path.join(dir, fileName), data } };
      });
    }),

    undo: exclusive(() => step(undoStack, redoStack, 'after', 'before')),
    redo: exclusive(() => step(redoStack, undoStack, 'before', 'after')),
  };
}
