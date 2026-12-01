import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAstro, parseComponentProps, buildPageModel, applyReorder, applyProp, findItem, eachElement } from '../lib/astro.mjs';
import { scanCssVars } from '../lib/css.mjs';

const PAGE = `---
import Layout from '../layouts/Layout.astro';
import Hero from '../components/Hero.astro';
const brand = '#333';
const items = [1, 2].filter((n) => n < 2);
---
<Layout title="t">
  <!-- メインビジュアル -->
  <Hero bg="#111" />

  <!-- 特長 -->
  <Features
    tone="plain"
    client:load
  />
  {items.map((n) => <Card n={n}>Don't panic {n > 0 ? 'a' : 'b'}</Card>)}
  <Voices bg={brand} />
  {/* 注文 */}
  <Cta />
</Layout>
`;

const HERO = `---
interface Props {
  /** 背景色 */
  bg?: string;
  textColor?: string; // 文字色
  tone?:
    | 'plain'
    | 'dark';
  title: string;
}
const { bg = '#1f4e79', textColor = "#fff", tone = 'plain', title } = Astro.props;
---
<section />
`;

const propsFor = (name) => (['Hero', 'Voices', 'Features'].includes(name) ? parseComponentProps(HERO) : null);

test('Props の型・初期値・コメントを読む', () => {
  const props = parseComponentProps(HERO);
  assert.deepEqual(props.map((p) => [p.name, p.doc, p.default, p.options]), [
    ['bg', '背景色', '#1f4e79', null],
    ['textColor', '文字色', '#fff', null],
    ['tone', null, 'plain', ['plain', 'dark']],
    ['title', null, null, null],
  ]);
});

test('レイアウトを省いて中のブロックを並べる', () => {
  const groups = buildPageModel(PAGE, propsFor);
  assert.equal(groups.length, 1);
  const items = groups[0].items;
  assert.deepEqual(items.map((i) => i.name ?? i.kind), ['Hero', 'Features', 'code', 'Voices', 'Cta']);
  assert.deepEqual(items.map((i) => i.label), ['メインビジュアル', '特長', null, null, '注文']);
  const voices = items[3].props.find((p) => p.name === 'bg');
  // bg={brand} は、このファイルの const brand = '#333' を書き換える形で変更できる
  assert.deepEqual([voices.editable, voices.via, voices.value], [true, 'brand', '#333']);
});

test('並べ替えてもコメントと空行の位置が保たれ、元に戻せる', () => {
  const groups = buildPageModel(PAGE, propsFor);
  const ids = groups[0].items.map((i) => i.id);
  const order = [ids[4], ids[1], ids[2], ids[3], ids[0]];
  const moved = applyReorder(PAGE, groups[0].id, order);
  assert.match(moved, /<Layout title="t">\n {2}\{\/\* 注文 \*\/\}\n {2}<Cta \/>\n\n {2}<!-- 特長 -->\n {2}<Features/);
  assert.match(moved, /<Voices bg=\{brand\} \/>\n {2}<!-- メインビジュアル -->\n {2}<Hero bg="#111" \/>\n<\/Layout>/);
  const again = buildPageModel(moved, propsFor)[0];
  const back = applyReorder(moved, again.id, [again.items[4].id, again.items[1].id, again.items[2].id, again.items[3].id, again.items[0].id]);
  assert.equal(back, PAGE);
});

test('属性の書き換え・追加・削除', () => {
  const groups = buildPageModel(PAGE, propsFor);
  const [hero, features] = groups[0].items;
  assert.match(applyProp(PAGE, hero.id, 'bg', '#abcdef'), /<Hero bg="#abcdef" \/>/);
  assert.match(applyProp(PAGE, hero.id, 'textColor', '#000'), /<Hero bg="#111" textColor="#000" \/>/);
  assert.match(applyProp(PAGE, hero.id, 'bg', null), /<Hero \/>/);
  assert.match(applyProp(PAGE, features.id, 'bg', '#eee'), /client:load\n {4}bg="#eee"\n {2}\/>/);
  assert.equal(findItem(groups, hero.id).name, 'Hero');
  assert.throws(() => applyProp(PAGE, hero.id, 'bg', '"><script>'));
});

test('入れ子・script・style を壊さずに読む', () => {
  const src = `<html><body><Header /><main><A /><B x="1 > 0" /></main><script>if (a < b) { "</main>" }</script><style>a{color:red}</style></body></html>`;
  const { root } = parseAstro(src);
  const body = root.children[0].children[0];
  assert.deepEqual(body.children.map((c) => c.name), ['Header', 'main', 'script', 'style']);
  const groups = buildPageModel(src);
  assert.deepEqual(groups[0].items.map((i) => i.name), ['Header', 'main']);
  assert.deepEqual(groups[0].items[1].groups[0].items.map((i) => i.name), ['A', 'B']);
});

test('CSS の色変数を読む', () => {
  const css = ':root {\n  /* メイン */\n  --main: #123456;\n  --sub: rgb(0 0 0 / 50%); /* サブ */\n  --w: 10px;\n}\n';
  assert.deepEqual(scanCssVars(css).map((v) => [v.name, v.label, v.value, css.slice(v.valueStart, v.valueEnd)]), [
    ['--main', 'メイン', '#123456', '#123456'],
    ['--sub', 'サブ', 'rgb(0 0 0 / 50%)', 'rgb(0 0 0 / 50%)'],
  ]);
});

test('ページ内の色(変数以外も)と画像の参照を読む', async () => {
  const { scanCssColors, scanCssUrls } = await import('../lib/css.mjs');
  const { findImageRefs } = await import('../lib/astro.mjs');
  const css = '.a {\n  /* 見出しの線 */\n  border-bottom: 3px solid #d9902f;\n  background: #fff url("./bg.png") no-repeat;\n  filter: url(#abc);\n  color: white;\n  box-shadow: 0 1px rgb(0 0 0 / 0.2), 0 0 #123456;\n}\n';
  assert.deepEqual(scanCssColors(css).map((c) => [c.name, c.label, c.value, css.slice(c.valueStart, c.valueEnd)]), [
    ['border-bottom', '見出しの線', '#d9902f', '#d9902f'],
    ['background', null, '#fff', '#fff'],
    ['color', null, 'white', 'white'],
    ['box-shadow', null, 'rgb(0 0 0 / 0.2)', 'rgb(0 0 0 / 0.2)'],
    ['box-shadow', null, '#123456', '#123456'],
  ]);
  assert.deepEqual(scanCssUrls(css).map((u) => [u.spec, css.slice(u.start, u.end)]), [['./bg.png', './bg.png'], ['#abc', '#abc']]);

  const page = `---\nimport Layout from './Layout.astro';\nimport visual from './visual.png';\n---\n<Layout><img src={visual.src} /><img src="/images/stamp.png" alt="a.png か" /><Hero image='/hero.jpg' /></Layout>`;
  assert.deepEqual(findImageRefs(page).map((r) => [r.spec, page.slice(r.start, r.end)]), [
    ['./visual.png', './visual.png'],
    ['/images/stamp.png', '/images/stamp.png'],
    ['/hero.jpg', '/hero.jpg'],
  ]);
});

// ---------------------------------------------------------------- プロジェクト全体(一時フォルダで)

async function fixture() {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createProject } = await import('../lib/project.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kumikae-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kumikae-data-'));
  const write = (file, data) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), data); };
  const read = (file) => fs.readFileSync(path.join(root, file)).toString();
  const exists = (file) => fs.existsSync(path.join(root, file));
  write('src/layouts/Layout.astro', `---\nimport '../styles/global.css';\n---\n<html><body><slot /></body></html>\n`);
  write('src/styles/global.css', ':root { --main: #111111; }\n');
  write('src/components/Card.astro', `---\nconst { tone = '#111111' } = Astro.props;\n---\n<div class="card p-4 bg-blue-500">x</div>\n<style>\n  .card { border: 1px solid #111111; }\n</style>\n`);
  const page = `---\nimport Layout from '../../../layouts/Layout.astro';\nimport Card from '../../../components/Card.astro';\nimport hero from './hero.png';\nimport './lp.css';\nconst list = [1, 2];\n---\n<Layout>\n  <main><img src={hero.src} /><img src="/shared.png" /></main>\n  <Card />\n  {list.map((n) => <p class="note" style="color: #222222">{n}</p>)}\n</Layout>\n<style>\n  h1 { color: #111111; border: 1px solid #222222; }\n</style>\n`;
  write('src/pages/lp/2026-11/index.astro', page);
  write('src/pages/lp/2026-11/lp.css', '.a { background: #111111; }\n');
  write('src/pages/lp/2026-11/hero.png', 'OLD');
  write('src/pages/top.astro', `---\nimport Layout from '../layouts/Layout.astro';\nimport Card from '../components/Card.astro';\n---\n<Layout><Card /><Card /></Layout>\n`);
  write('public/shared.png', 'SHARED');
  const project = await createProject(root, { dataDir });
  const cleanup = () => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { project, root, dataDir, read, write, exists, cleanup, createProject };
}

const P11 = 'src/pages/lp/2026-11/index.astro';

test('日付の入った名前から、新しい版の名前を提案する', async () => {
  const { datedName } = await import('../lib/project.mjs');
  assert.deepEqual(['2026-11', '20261105', 'lp_2026_11_05', 'about'].map((n) => datedName(n, new Date(2026, 11, 2))), ['2026-12', '20261202', 'lp_2026_12_02', null]);
});

test('複製した版の中だけを変え、元の版は変わらない', async () => {
  const { project, read, exists, cleanup } = await fixture();
  const copy = (await project.duplicate({ file: P11, name: '2026-12' })).file;
  assert.equal(copy, 'src/pages/lp/2026-12/index.astro');
  await assert.rejects(project.duplicate({ file: P11, name: '2026-12' }), /すでにあります/);
  await assert.rejects(project.duplicate({ file: P11, name: '../x' }), /半角/);

  const page = await project.readPage(copy);
  assert.deepEqual(page.unit, { kind: 'folder', path: 'src/pages/lp/2026-12' });
  const byFile = Object.fromEntries(page.styles.map((f) => [f.file, f]));
  assert.deepEqual(page.styles.map((f) => [f.file, f.scope, f.role]), [
    ['src/pages/lp/2026-12/index.astro', 'page', 'page'],
    ['src/pages/lp/2026-12/lp.css', 'page', 'css'],
    ['src/layouts/Layout.astro', 'shared', 'layout'],
    ['src/components/Card.astro', 'shared', 'component'],
    ['src/styles/global.css', 'shared', 'css'],
  ]);
  assert.deepEqual(byFile[copy].colors.map((c) => [c.id, c.value]), [['css:0', '#111111'], ['css:1', '#222222'], ['attr:0', '#222222']]);
  assert.deepEqual(byFile['src/components/Card.astro'].usedBy, { count: 3, pages: ['/lp/2026-11/', '/lp/2026-12/', '/top'] });
  assert.deepEqual(page.images.map((i) => [i.spec, i.inUnit]), [['./hero.png', true], ['/shared.png', false]]);

  // 同じ色を 2 ファイルまとめて変えて、1 回で戻す
  const css = byFile['src/pages/lp/2026-12/lp.css'];
  await project.edit({ file: copy, rev: page.rev, page: copy, edits: [{ id: 'css:0', old: '#111111', value: '#abcdef' }], batch: 'b1' });
  await project.edit({ file: css.file, rev: css.rev, page: copy, edits: [{ id: 'css:0', old: '#111111', value: '#abcdef' }], batch: 'b1' });
  assert.match(read(copy), /color: #abcdef; border: 1px solid #222222/);
  assert.equal(read(css.file), '.a { background: #abcdef; }\n');
  await project.undo();
  assert.equal(read(css.file), '.a { background: #111111; }\n');
  assert.match(read(copy), /color: #111111/);
  await assert.rejects(project.edit({ file: copy, rev: page.rev, page: copy, edits: [{ id: 'css:0', old: '#111111', value: 'red' }] }), /形で入力/);
  await assert.rejects(project.edit({ file: copy, rev: page.rev, page: copy, edits: [{ id: 'css:0', old: '#999999', value: '#000000' }] }), /内容が変わっています/);

  // 上書き: ファイル名はそのまま、ソースも変わらない。元の版の画像は別物のまま
  await project.overwriteImage({ file: copy, rev: page.rev, index: 0, name: 'anything.png', page: copy }, Buffer.from('NEW'));
  assert.equal(read('src/pages/lp/2026-12/hero.png'), 'NEW');
  assert.equal(read('src/pages/lp/2026-11/hero.png'), 'OLD');
  await assert.rejects(project.overwriteImage({ file: copy, rev: page.rev, index: 0, name: 'a.jpg', page: copy }, Buffer.from('X')), /同じ形式/);
  await project.undo();
  assert.equal(read('src/pages/lp/2026-12/hero.png'), 'OLD');
  await project.redo();
  assert.equal(read('src/pages/lp/2026-12/hero.png'), 'NEW');

  // 共有の画像は、許可なしには上書きできない。別名で差し替えれば元の画像は変わらない
  await assert.rejects(project.overwriteImage({ file: copy, rev: page.rev, index: 1, name: 's.png', page: copy }, Buffer.from('X')), /ほかのページ/);
  await project.replaceImage({ file: copy, rev: page.rev, index: 1, name: '冬 winter.png', page: copy }, Buffer.from('WINTER'));
  assert.equal(read('public/shared.png'), 'SHARED');
  assert.equal(read('public/winter.png'), 'WINTER');
  assert.match(read(copy), /<img src="\/winter\.png" \/>/);
  assert.match(read(P11), /<img src="\/shared\.png" \/>/);
  await project.undo();
  assert.ok(!exists('public/winter.png'));
  cleanup();
});

test('ほかのページでも使うファイルは、許可したときだけ書き換える', async () => {
  const { project, read, cleanup } = await fixture();
  const page = await project.readPage(P11);
  const card = page.styles.find((f) => f.file === 'src/components/Card.astro');
  const edits = [{ id: 'css:0', old: '#111111', value: '#333333' }];
  await assert.rejects(project.edit({ file: card.file, rev: card.rev, page: P11, edits }), /ほかのページ/);
  await assert.rejects(project.edit({ file: card.file, rev: card.rev, edits }), /ほかのページ/);
  assert.match(read(card.file), /solid #111111/);
  await project.edit({ file: card.file, rev: card.rev, page: P11, allowShared: true, edits });
  assert.match(read(card.file), /solid #333333/);

  // クラスの書き換えも同じ。使えない文字は断る
  const next = (await project.readPage(P11)).styles.find((f) => f.file === card.file);
  assert.deepEqual(next.classes, [{ id: 'class:0', tag: 'div', value: 'card p-4 bg-blue-500' }]);
  const cls = (value) => project.edit({ file: card.file, rev: next.rev, page: P11, allowShared: true, edits: [{ id: 'class:0', old: 'card p-4 bg-blue-500', value }] });
  await assert.rejects(cls('card"><script>'), /使えない文字/);
  await cls('card p-4 bg-[#1e5f8f]');
  assert.match(read(card.file), /<div class="card p-4 bg-\[#1e5f8f\]">x<\/div>/);
  cleanup();
});

test('保存するまでは、まとめて保存前の状態に戻せる(起動し直しても)', async () => {
  const { project, root, dataDir, read, exists, cleanup, createProject } = await fixture();
  const before = read(P11);
  const copy = (await project.duplicate({ file: P11, name: '2026-12' })).file;
  const page = await project.readPage(P11);
  await project.edit({ file: P11, rev: page.rev, page: P11, edits: [{ id: 'css:1', old: '#222222', value: '#ff0000' }] });
  await project.overwriteImage({ file: P11, rev: (await project.readPage(P11)).rev, index: 0, name: 'x.png', page: P11 }, Buffer.from('NEW'));
  assert.deepEqual(project.changes().map((c) => [c.file, c.status]), [
    ['src/pages/lp/2026-11/hero.png', 'changed'],
    ['src/pages/lp/2026-11/index.astro', 'changed'],
    ['src/pages/lp/2026-12/', 'added'],
  ]);

  // ツールを起動し直しても、控えは残っている
  const again = await createProject(root, { dataDir });
  assert.equal(again.history().dirty, 3);
  await again.discard();
  assert.equal(read(P11), before);
  assert.equal(read('src/pages/lp/2026-11/hero.png'), 'OLD');
  assert.ok(!exists(copy));
  assert.equal(again.history().dirty, 0);

  // 保存したあとは、破棄しても消えない
  const p2 = await again.readPage(P11);
  await again.edit({ file: P11, rev: p2.rev, page: P11, edits: [{ id: 'css:1', old: '#222222', value: '#00ff00' }] });
  await again.save();
  await again.discard();
  assert.match(read(P11), /solid #00ff00/);
  cleanup();
});

test('検索: 色は書き方が違っても見つかり、近いファイルから並ぶ', async () => {
  const { project, cleanup } = await fixture();
  const hit = project.search({ q: 'rgb(17, 17, 17)', page: P11 });
  assert.deepEqual(hit.groups.map((g) => [g.file, g.scope, g.colors.map((c) => c.id)]), [
    ['src/pages/lp/2026-11/index.astro', 'page', ['css:0']],
    ['src/pages/lp/2026-11/lp.css', 'page', ['css:0']],
    ['src/components/Card.astro', 'shared', ['css:0', 'code:0']],
    ['src/styles/global.css', 'shared', ['css:0']],
  ]);
  assert.deepEqual(project.search({ q: 'bg-blue', page: P11 }).groups.map((g) => [g.file, g.classes.map((c) => c.value)]), [['src/components/Card.astro', ['card p-4 bg-blue-500']]]);
  assert.deepEqual(project.search({ q: '背景', page: P11 }).groups.map((g) => g.file), ['src/pages/lp/2026-11/lp.css']);
  cleanup();
});

test('壊れる書き換えは、書く前に止める', async () => {
  const { project, read, write, cleanup } = await fixture();
  // 並べ替え対象を読み違えそうな書き方(閉じタグが合わない)では、並べ替え自体を出さない
  write('src/pages/odd.astro', '<div><Card /><Card /></span>\n');
  const odd = await project.readPage('src/pages/odd.astro');
  assert.deepEqual(odd.groups, []);
  assert.ok(odd.caution);
  // src の外や、対象外の種類のファイルには触れない
  await assert.rejects(project.readPage('../outside.astro'), /src フォルダの外/);
  await assert.rejects(project.readPage('src/pages/lp/2026-11/hero.png'), /形式/);
  // 画面が見ていた版と違えば書かない
  const page = await project.readPage(P11);
  write(P11, `${read(P11)}\n<!-- 追記 -->\n`);
  await assert.rejects(project.edit({ file: P11, rev: page.rev, page: P11, edits: [{ id: 'css:0', old: '#111111', value: '#000000' }] }), /別の場所で変更/);
  cleanup();
});

test('ブロックをほかのページから持ってくる・初期状態で置く・削除する', async () => {
  const { project, read, write, cleanup } = await fixture();
  write('src/components/Hero.astro', `---\ninterface Props {\n  title: string;\n  bg?: string;\n}\nconst { title, bg = '#000000' } = Astro.props;\n---\n<h1>{title}</h1>\n`);
  write('src/components/Note.astro', '<p>note</p>\n');
  write('src/pages/top.astro', `---\nimport Layout from '../layouts/Layout.astro';\nimport Card from '../components/Card.astro';\nimport Hero from '../components/Hero.astro';\nconst t = 'x';\n---\n<Layout>\n  <!-- メイン -->\n  <Hero title="ようこそ" bg="#123456" />\n\n  <Card />\n\n  <Hero title={t} />\n</Layout>\n`);

  const parts = await project.listParts();
  assert.deepEqual(parts.map((p) => [p.name, p.required, p.usages.map((u) => [u.where, u.label])]), [
    ['Card', [], [['/lp/2026-11/', null], ['/top', null]]],
    ['Hero', ['title'], [['/top', 'メイン']]],
    ['Note', [], []],
  ]);

  // /top の Hero(見出しコメントつき)を、2026-11 の Card の下へ。import も足される
  let page = await project.readPage(P11);
  const card = page.groups[0].items.find((i) => i.name === 'Card');
  const hero = parts[1].usages[0];
  await project.addBlock({ file: P11, rev: page.rev, at: { id: card.id, where: 'after' }, source: { page: hero.page, id: hero.id } });
  assert.match(read(P11), /import '\.\/lp\.css';\nimport Hero from '\.\.\/\.\.\/\.\.\/components\/Hero\.astro';\nconst list/);
  assert.match(read(P11), /  <Card \/>\n  <!-- メイン -->\n  <Hero title="ようこそ" bg="#123456" \/>\n  \{list\.map/);

  // 初期状態で置く(必須の設定がない部品)。先頭へ
  page = await project.readPage(P11);
  await project.addBlock({ file: P11, rev: page.rev, at: { id: page.groups[0].items[0].id, where: 'before' }, source: { component: 'src/components/Note.astro' } });
  assert.match(read(P11), /<Layout>\n  <Note \/>\n  <main>/);
  assert.match(read(P11), /import Note from '\.\.\/\.\.\/\.\.\/components\/Note\.astro';/);

  // プログラムに依存するブロックは持ってこられない
  page = await project.readPage(P11);
  const top = await project.readPage('src/pages/top.astro');
  const dynamicHero = top.groups[0].items.at(-1);
  assert.equal(dynamicHero.dynamic, true);
  await assert.rejects(project.addBlock({ file: P11, rev: page.rev, at: { id: card.id, where: 'after' }, source: { page: 'src/pages/top.astro', id: dynamicHero.id } }), /依存/);

  // 削除: 見出しコメントごと消え、空行が二重に残らない
  await project.removeBlock({ file: 'src/pages/top.astro', rev: top.rev, item: top.groups[0].items[1].id });
  assert.match(read('src/pages/top.astro'), /<Hero title="ようこそ" bg="#123456" \/>\n\n  <Hero title=\{t\} \/>\n<\/Layout>/);
  const top2 = await project.readPage('src/pages/top.astro');
  await project.removeBlock({ file: 'src/pages/top.astro', rev: top2.rev, item: top2.groups[0].items[0].id });
  assert.match(read('src/pages/top.astro'), /<Layout>\n  <Hero title=\{t\} \/>\n<\/Layout>/);
  await project.undo();
  await project.undo();
  assert.match(read('src/pages/top.astro'), /<!-- メイン -->\n  <Hero title="ようこそ" bg="#123456" \/>\n\n  <Card \/>\n\n  <Hero/);
  cleanup();
});

test('文章を直す: テンプレートの文字・プログラム内の文字列・部品に渡している文字', async () => {
  const { project, read, write, cleanup } = await fixture();
  const file = 'src/pages/text.astro';
  write(file, `---\nimport Card from '../components/Card.astro';\nconst items = [{ title: '当日焙煎' }, { title: "It's fresh" }];\n---\n<h1>\n  こんにちは<br />世界\n</h1>\n<Card title="見出し" />\n{items.map((i) => <li>{i.title}</li>)}\n`);
  const page = await project.readPage(file);
  const texts = page.styles[0].texts;
  assert.deepEqual(texts.map((t) => [t.id, t.value]), [
    ['text:0', 'こんにちは'], ['text:1', '世界'],
    ['str:0', '当日焙煎'], ['str:1', "It's fresh"],
    ['ptext:0', '見出し'],
  ]);
  const edit = (id, old, value, rev) => project.edit({ file, rev, page: file, edits: [{ id, old, value }] });
  await assert.rejects(edit('text:0', 'こんにちは', '<b>だめ</b>', page.rev), /記号は使えません/);
  await assert.rejects(edit('str:0', '当日焙煎', "it's", page.rev), /' の記号は使えません/);
  let rev = (await edit('text:0', 'こんにちは', 'こんばんは', page.rev)).rev;
  rev = (await edit('str:0', '当日焙煎', '毎朝焙煎', rev)).rev;
  await edit('ptext:0', '見出し', '新しい見出し', rev);
  assert.match(read(file), /<h1>\n  こんばんは<br \/>世界\n<\/h1>\n<Card title="新しい見出し" \/>/);
  assert.match(read(file), /\{ title: '毎朝焙煎' \}/);
  assert.deepEqual(project.search({ q: '焙煎', page: file }).groups.map((g) => g.texts.map((t) => t.value)), [['毎朝焙煎']]);
  cleanup();
});

test('変数で渡している値は定義元を書き換える・ひな形ページの URL の形', async () => {
  const { project, read, write, cleanup } = await fixture();
  write('src/components/Hero.astro', `---\ninterface Props {\n  /** 見出し */\n  title: string;\n  bg?: string;\n}\nconst { title, bg = '#000000' } = Astro.props;\n---\n<h1>{title}</h1>\n`);
  const file = 'src/pages/const.astro';
  write(file, `---\nimport Hero from '../components/Hero.astro';\nconst brand = '#3b2f2f';\nconst heading: string = "ようこそ";\nconst n = 1;\n---\n<main>\n  <Hero bg={brand} title={heading} />\n  <Hero bg={n > 0 ? brand : '#fff'} title="x" />\n</main>\n`);
  let page = await project.readPage(file);
  const [first, second] = page.groups[0].items;
  assert.deepEqual(first.props.map((p) => [p.name, p.type, p.value, p.editable, p.via]), [['title', 'text', 'ようこそ', true, 'heading'], ['bg', 'color', '#3b2f2f', true, 'brand']]);
  assert.equal(second.props.find((p) => p.name === 'bg').editable, false);
  await project.setProp({ file, rev: page.rev, item: first.id, prop: 'bg', value: '#123456' });
  page = await project.readPage(file);
  await project.setProp({ file, rev: page.rev, item: first.id, prop: 'title', value: 'いらっしゃいませ' });
  assert.match(read(file), /const brand = '#123456';\nconst heading: string = "いらっしゃいませ";/);
  assert.match(read(file), /<Hero bg=\{brand\} title=\{heading\} \/>/);
  page = await project.readPage(file);
  await assert.rejects(project.setProp({ file, rev: page.rev, item: first.id, prop: 'title', value: 'a"b' }), /使えない文字/);

  write('src/pages/blog/[...slug].astro', '<p>post</p>\n');
  write('src/pages/shop/[category]/item-[id].astro', '<p>item</p>\n');
  const patterns = Object.fromEntries(project.listFiles().filter((f) => f.pattern).map((f) => [f.file, new RegExp(f.pattern)]));
  const blog = patterns['src/pages/blog/[...slug].astro'];
  const item = patterns['src/pages/shop/[category]/item-[id].astro'];
  assert.deepEqual(['/blog', '/blog/a', '/blog/2026/b/', '/blogs/a', '/about'].map((u) => blog.test(u)), [true, true, true, false, false]);
  assert.deepEqual(['/shop/tea/item-3', '/shop/tea/item-3/', '/shop/tea/x-3', '/shop/item-3'].map((u) => item.test(u)), [true, true, false, false]);
  cleanup();
});

test('.astro の外にある文章: データファイル(consts.ts / json)と記事(Markdown)', async () => {
  const { scanScript, scanJson, scanMarkdown } = await import('../lib/content.mjs');
  const ts = `// 'コメント'\nimport { z } from 'astro/zod';\nexport const SITE_TITLE = 'Astro Blog';\nexport const nav = [{ 'label': "ホーム", href: '/' }, { label: 'It\\'s', color: '#ff0000' }];\nconst t = \`テンプレート 'x'\`;\n`;
  const a = scanScript(ts);
  assert.deepEqual(a.str.map((x) => [x.value, ts.slice(x.start, x.end)]), [['Astro Blog', 'Astro Blog'], ['ホーム', 'ホーム']]);
  assert.deepEqual(a.code.map((x) => x.value), ['#ff0000']);
  const json = '{ "title": "店舗案内", "items": ["営業時間", "/about", "a\\"b"], "n": 1 }';
  assert.deepEqual(scanJson(json).str.map((x) => [x.value, json.slice(x.start, x.end)]), [['店舗案内', '店舗案内'], ['営業時間', '営業時間']]);
  const md = `---\ntitle: 'First post'\ndescription: はじめての記事です\npubDate: 'Jul 08 2022'\nheroImage: '../../assets/hero.jpg'\ndraft: false\n---\n\n# 見出し\n\n本文の 1 行目。**強調**あり。\n\n- 箇条書き\n1. 番号つき\n\n\`\`\`js\nconst x = '触らない';\n\`\`\`\n\n<Card title="x" />\n`;
  const m = scanMarkdown(md);
  assert.deepEqual(m.str.map((x) => x.value), ['First post', 'Jul 08 2022']);
  assert.deepEqual(m.plain.map((x) => [x.value, md.slice(x.start, x.end)]), [['はじめての記事です', 'はじめての記事です']]);
  assert.deepEqual(m.text.map((x) => [x.value, md.slice(x.start, x.end)]), [['見出し', '見出し'], ['本文の 1 行目。**強調**あり。', '本文の 1 行目。**強調**あり。'], ['箇条書き', '箇条書き'], ['番号つき', '番号つき']]);

  const { project, read, write, cleanup } = await fixture();
  write('src/consts.ts', "export const SITE_TITLE = 'みなと焙煎所';\n");
  write('src/content/blog/first.md', md);
  write('src/pages/site.astro', `---\nimport { SITE_TITLE } from '../consts';\n---\n<h1>{SITE_TITLE}</h1>\n`);
  const file = 'src/pages/site.astro';
  const page = await project.readPage(file);
  const consts = page.styles.find((f) => f.file === 'src/consts.ts');
  assert.deepEqual([consts.scope, consts.texts.map((t) => t.value)], ['shared', ['みなと焙煎所']]);
  // データファイルは共通なので、許可が要る。記事はその記事自身にしか影響しないので、許可なしで直せる
  const edit = { file: consts.file, rev: consts.rev, page: file, edits: [{ id: 'str:0', old: 'みなと焙煎所', value: 'みなとロースタリー' }] };
  await assert.rejects(project.edit(edit), /ほかのページ/);
  await project.edit({ ...edit, allowShared: true });
  assert.equal(read('src/consts.ts'), "export const SITE_TITLE = 'みなとロースタリー';\n");
  const hit = project.search({ q: 'はじめての記事', page: file }).groups[0];
  assert.deepEqual([hit.file, hit.scope, hit.texts.map((t) => t.id)], ['src/content/blog/first.md', 'content', ['plain:0']]);
  await assert.rejects(project.edit({ file: hit.file, rev: hit.rev, page: file, edits: [{ id: 'plain:0', old: 'はじめての記事です', value: '注意: だめ' }] }), /使えません/);
  await project.edit({ file: hit.file, rev: hit.rev, page: file, edits: [{ id: 'plain:0', old: 'はじめての記事です', value: '2 本目の記事です' }] });
  const body = project.search({ q: '本文の 1 行目', page: file }).groups[0];
  await project.edit({ file: body.file, rev: body.rev, page: file, edits: [{ id: body.texts[0].id, old: body.texts[0].value, value: '書き直した本文。' }] });
  assert.match(read('src/content/blog/first.md'), /description: 2 本目の記事です\n/);
  assert.match(read('src/content/blog/first.md'), /# 見出し\n\n書き直した本文。\n\n- 箇条書き/);
  assert.match(read('src/content/blog/first.md'), /const x = '触らない';/);
  cleanup();
});

test('改行が CRLF(Windows)のファイルでも、狙った場所だけを書き換える', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { project, root, read, cleanup } = await fixture();
  const all = [];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (/\.(astro|css|md|ts)$/.test(e.name)) all.push(p); } })(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'src/content'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/content/a.md'), "---\ntitle: 'CRLF の記事'\nlead: そのままの値\n---\n\n# 見出し\n\n本文です。\n");
  all.push(path.join(root, 'src/content/a.md'));
  for (const file of all) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));

  const result = await project.stress();
  assert.deepEqual(result.failures, []);
  assert.ok(result.checks > 10, `checks = ${result.checks}`);

  // 並べ替えて元に戻すと、CRLF のまま完全に一致する
  const before = read(P11);
  assert.ok(before.includes('\r\n'));
  const page = await project.readPage(P11);
  const ids = page.groups[0].items.map((i) => i.id);
  await project.reorder({ file: P11, rev: page.rev, group: page.groups[0].id, order: [...ids].reverse() });
  assert.notEqual(read(P11), before);
  assert.ok(!/[^\r]\n/.test(read(P11)));
  await project.undo();
  assert.equal(read(P11), before);
  const md = project.search({ q: 'CRLF の記事' }).groups[0];
  await project.edit({ file: md.file, rev: md.rev, edits: [{ id: md.texts[0].id, old: 'CRLF の記事', value: '直した記事' }] });
  assert.match(read('src/content/a.md'), /^---\r\ntitle: '直した記事'\r\nlead: そのままの値\r\n---\r\n/);
  cleanup();
});

test('条件式の中の文章・色、Vue / Svelte / React の部品、記事だけのサイト', async () => {
  const { project, root, dataDir, read, write, cleanup, createProject } = await fixture();
  write('src/components/Hero.astro', `---\ninterface Props {\n  title: string;\n  bg?: string;\n}\nconst { title, bg = '#000000' } = Astro.props;\n---\n<h1>{title}</h1>\n`);
  write('src/components/Counter.vue', `<script setup>\nconst label = 'ボタン';\n</script>\n<template>\n  <button class="bg-sky-700" :title="'x'">カウント {{ n }}</button>\n</template>\n<style scoped>\nbutton { color: #111111; }\n</style>\n`);
  write('src/components/Badge.tsx', `export default function Badge() {\n  const label = 'おすすめ';\n  return <span style={{ color: '#ff0000' }}>{label}</span>;\n}\n`);
  const file = 'src/pages/cond.astro';
  write(file, `---\nimport Hero from '../components/Hero.astro';\nimport Counter from '../components/Counter.vue';\nimport Badge from '../components/Badge.tsx';\nconst open = true;\n---\n<main>\n  <Hero title={open ? '受付中' : "終了"} bg={open ? '#00aa00' : '#aa0000'} />\n  <p class:list={['p-4 bg-teal-50', open && 'text-teal-700']}>{open ? '営業しています' : 'お休みです'}</p>\n  <Counter client:load />\n  <Badge />\n</main>\n`);

  let page = await project.readPage(file);
  const own = page.styles[0];
  const hero = page.groups[0].items[0];
  // 条件で決まる設定は、そのままでは変えられないが、式の中の値はブロックの位置で結び付けて取り出せる
  assert.deepEqual(hero.props.map((p) => [p.name, p.editable]), [['title', false], ['bg', false]]);
  assert.deepEqual(own.colors.filter((c) => c.kind === 'attr' && c.el === hero.pos && c.attr === 'bg').map((c) => c.value), ['#00aa00', '#aa0000']);
  assert.deepEqual(own.texts.filter((t) => t.el === hero.pos && t.attr === 'title').map((t) => t.value), ['受付中', '終了']);
  assert.deepEqual(own.texts.filter((t) => t.kind === 'str' && !t.attr).map((t) => t.value), ['営業しています', 'お休みです']);
  assert.deepEqual(own.classes.map((c) => c.value), ['p-4 bg-teal-50', 'text-teal-700']);
  const second = own.texts.find((t) => t.value === '終了');
  const color = own.colors.find((c) => c.value === '#aa0000');
  let rev = (await project.edit({ file, rev: page.rev, page: file, edits: [{ id: second.id, old: '終了', value: '本日は終了' }] })).rev;
  rev = (await project.edit({ file, rev, page: file, edits: [{ id: color.id, old: '#aa0000', value: '#993333' }] })).rev;
  await project.edit({ file, rev, page: file, edits: [{ id: 'class:1', old: 'text-teal-700', value: 'text-[#0f766e]' }] });
  assert.match(read(file), /<Hero title=\{open \? '受付中' : "本日は終了"\} bg=\{open \? '#00aa00' : '#993333'\} \/>/);
  assert.match(read(file), /class:list=\{\['p-4 bg-teal-50', open && 'text-\[#0f766e\]'\]\}/);

  // 読み込んでいる Vue / React の部品: 文章・色・クラスが見つかり、共通として扱われる
  page = await project.readPage(file);
  const vue = page.styles.find((f) => f.file.endsWith('Counter.vue'));
  const tsx = page.styles.find((f) => f.file.endsWith('Badge.tsx'));
  assert.deepEqual([vue.scope, vue.texts.map((t) => t.value), vue.colors.map((c) => c.value), vue.classes.map((c) => c.value)], ['shared', ['カウント'], ['#111111'], ['bg-sky-700']]);
  assert.deepEqual([tsx.scope, tsx.texts.map((t) => t.value), tsx.colors.map((c) => c.value)], ['shared', ['おすすめ'], ['#ff0000']]);
  await assert.rejects(project.edit({ file: vue.file, rev: vue.rev, page: file, edits: [{ id: vue.texts[0].id, old: 'カウント', value: '回数' }] }), /ほかのページ/);
  await project.edit({ file: vue.file, rev: vue.rev, page: file, allowShared: true, edits: [{ id: vue.texts[0].id, old: 'カウント', value: '回数' }] });
  assert.match(read(vue.file), /<button class="bg-sky-700" :title="'x'">回数 \{\{ n \}\}<\/button>/);
  cleanup();

  // src/pages が無くても astro.config があれば開ける(記事だけでできたサイト)
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'kumikae-docs-'));
  fs.mkdirSync(path.join(docs, 'src/content/docs'), { recursive: true });
  fs.writeFileSync(path.join(docs, 'astro.config.mjs'), 'export default {};\n');
  fs.writeFileSync(path.join(docs, 'src/content/docs/intro.md'), '---\ntitle: はじめに\n---\n\n最初の段落です。\n');
  const site = await createProject(docs, { dataDir });
  assert.deepEqual(site.listFiles(), [{ file: null, kind: 'site', route: '/', pattern: null, title: null }]);
  const hit = site.search({ q: 'はじめに' }).groups[0];
  await site.edit({ file: hit.file, rev: hit.rev, edits: [{ id: hit.texts[0].id, old: 'はじめに', value: 'ようこそ' }] });
  assert.equal(fs.readFileSync(path.join(docs, 'src/content/docs/intro.md'), 'utf8'), '---\ntitle: ようこそ\n---\n\n最初の段落です。\n');
  await assert.rejects(createProject(os.tmpdir(), { dataDir }), /src\/pages が見つかりません/);
  fs.rmSync(docs, { recursive: true, force: true });
});

test('React の部品: タグの間の文章を拾い、プログラムの一部は拾わない', async () => {
  const { scanJsxText } = await import('../lib/content.mjs');
  const tsx = `import { useState } from 'react';\nexport default function Counter({ items }: { items: Array<string> }) {\n  const [n, setN] = useState<number>(0);\n  const ok = n > 1 && n < 5;\n  return (\n    <section className="box">\n      <h2>カウンター</h2>\n      <p>\n        いまの数: {n}\n      </p>\n      <button onClick={() => setN(n + 1)}>増やす</button>\n      <small>Thanks for visiting</small>\n    </section>\n  );\n}\n`;
  assert.deepEqual(scanJsxText(tsx).map((t) => [t.tag, t.value, tsx.slice(t.start, t.end)]), [
    ['h2', 'カウンター', 'カウンター'],
    ['small', 'Thanks for visiting', 'Thanks for visiting'],
  ]);
});

test('Astro 6 以前のコンパイラ(@astrojs/compiler)とも、タグの読み取りを突き合わせる', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { root, write, read, cleanup, createProject, dataDir } = await fixture();
  // 古いコンパイラの癖をまねた代役: 位置は UTF-8 のバイト数、<meta> は 1 つずれる、<html> は位置なし、終了位置は当てにならない
  const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'kumikae-stub-'));
  const dir = path.join(stub, 'node_modules', '@astrojs', 'compiler');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(stub, 'package.json'), '{"name":"stub"}');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"@astrojs/compiler","type":"module","exports":"./index.mjs"}');
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export async function transform() { return { code: '', diagnostics: [] }; }
    export async function parse(src) {
      const children = [];
      const body = src.replace(/^---[\\s\\S]*?\\n---/, (m) => ' '.repeat(m.length));
      for (const m of body.matchAll(/<([A-Za-z][\\w.]*)/g)) {
        if (src.includes('stub:drop') && m[1] === 'Card') continue;
        const at = Buffer.byteLength(src.slice(0, m.index));
        const node = { type: /^[A-Z]/.test(m[1]) ? 'component' : 'element', name: m[1], children: [] };
        if (m[1] !== 'html') node.position = { start: { offset: m[1] === 'meta' ? at + 1 : at }, end: { offset: at + 3 } };
        children.push(node);
      }
      return { ast: { type: 'root', children } };
    }
  `);
  const file = 'src/pages/old.astro';
  const page = (extra) => `---\nimport Card from '../components/Card.astro';\n---\n<html>\n  <meta charset="utf-8">\n  <!-- 日本語の見出し（全角）${extra} -->\n  <Card />\n\n  <!-- 二つめ -->\n  <Card tone="#222222" />\n</html>\n`;
  write(file, page(''));
  const project = await createProject(root, { dataDir, compilerFrom: stub });

  const ok = await project.readPage(file);
  assert.equal(ok.groups[0].items.length, 2);
  await project.reorder({ file, rev: ok.rev, group: ok.groups[0].id, order: ok.groups[0].items.map((i) => i.id).reverse() });
  assert.ok(read(file).indexOf('二つめ') < read(file).indexOf('日本語の見出し'));

  // コンパイラ側にタグが 1 つでも見つからなければ、並べ替え・追加・削除は出さない(色や文章は直せる)
  write(file, page(' stub:drop'));
  const odd = await project.readPage(file);
  assert.deepEqual(odd.groups, []);
  assert.ok(odd.caution);
  await assert.rejects(project.removeBlock({ file, rev: odd.rev, item: '0.0' }), /特殊な書き方/);
  const tone = odd.styles.find((s) => s.file === file).colors.find((c) => c.value === '#222222');
  await project.edit({ file, rev: odd.rev, page: file, edits: [{ id: tone.id, old: '#222222', value: '#333333' }] });
  assert.ok(read(file).includes('tone="#333333"'));
  fs.rmSync(stub, { recursive: true, force: true });
  cleanup();
});

test('式の中で yield しているタグも読み取る', () => {
  const src = `{(async function* () {\n  yield <Fragment set:html={html} />;\n})()}\n<Show><slot /></Show>\n`;
  const names = [];
  eachElement(parseAstro(src).root, (el) => names.push(el.name));
  assert.deepEqual(names, ['Fragment', 'Show', 'slot']);
});
