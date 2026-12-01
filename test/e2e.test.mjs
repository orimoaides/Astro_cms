// 起動からの通しテスト。サンプルサイト(examples/demo-site)に Astro が入っているときだけ動く。
//   cd examples/demo-site && npm ci && cd ../.. && npm run test:e2e

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(here, '..');
// KUMIKAE_E2E_SITE で、同じ内容の別のサイト(Astro のバージョン違いなど)に対しても実行できる
const site = process.env.KUMIKAE_E2E_SITE ? path.resolve(process.env.KUMIKAE_E2E_SITE) : path.join(tool, 'examples', 'demo-site');
const installed = fs.existsSync(path.join(site, 'node_modules', 'astro'));
const PORT = 4470;
const base = `http://127.0.0.1:${PORT}/__kumikae/api`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

test('起動 → プレビューの中継 → 書き換え → 保存前に戻す', { skip: !installed && 'examples/demo-site に Astro が入っていません', timeout: 180000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kumikae-e2e-'));
  const page = 'src/pages/index.astro';
  const original = fs.readFileSync(path.join(site, page), 'utf8');
  const hero = fs.readFileSync(path.join(site, 'src/components/Hero.astro'), 'utf8');
  const server = spawn(process.execPath, ['server.mjs', site, '--no-open', '--port', String(PORT), '--dev-port', '4371', '--data-dir', dataDir], { cwd: tool, stdio: 'pipe' });
  let log = '';
  server.stdout.on('data', (c) => { log += c; });
  server.stderr.on('data', (c) => { log += c; });

  try {
    // 編集画面と、サイトの開発サーバー(プレビュー)が立ち上がるのを待つ
    let info;
    for (let i = 0; i < 150; i++) {
      await sleep(1000);
      try { info = (await api('GET', '/info')).data; } catch { continue; }
      if (info.preview.status !== 'starting') break;
    }
    assert.equal(info?.preview.status, 'ready', `プレビューが起動しない: ${info?.preview.message}\n${log}`);
    assert.equal(info.project.validates, true);
    assert.ok(info.files.some((f) => f.file === page && f.route === '/'));

    // プレビューは編集画面と同じアドレスで中継される。アドレスバーから開くと編集画面へ
    const preview = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { 'sec-fetch-dest': 'iframe' } });
    assert.match(await preview.text(), /<title>みなと焙煎所<\/title>/);
    const direct = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { 'sec-fetch-dest': 'document' }, redirect: 'manual' });
    assert.equal(direct.status, 302);

    // 並べ替え
    let model = (await api('GET', `/page?file=${encodeURIComponent(page)}`)).data;
    const group = model.groups[0];
    assert.deepEqual(group.items.map((i) => i.name), ['Hero', 'Features', 'Beans', 'Voices', 'Access', 'CallToAction']);
    const ids = group.items.map((i) => i.id);
    const moved = await api('POST', '/reorder', { file: page, rev: model.rev, group: group.id, order: [...ids.slice(1), ids[0]] });
    assert.equal(moved.status, 200);
    assert.match(fs.readFileSync(path.join(site, page), 'utf8'), /<CallToAction buttonColor="#d9902f" \/>\n\n {2}<!-- メインビジュアル -->\n {2}<Hero bg="#1f4e79" \/>\n<\/Layout>/);

    // 共通の部品は、許可なしには書き換えられない。許可すれば書き換わる
    model = (await api('GET', `/page?file=${encodeURIComponent(page)}`)).data;
    const shared = model.styles.find((f) => f.file === 'src/components/Hero.astro');
    const entry = shared.colors.find((c) => c.kind === 'code');
    const edit = { file: shared.file, rev: shared.rev, page, edits: [{ id: entry.id, old: entry.value, value: '#101010' }] };
    assert.equal((await api('POST', '/edit', edit)).status, 403);
    assert.equal(fs.readFileSync(path.join(site, shared.file), 'utf8'), hero);
    assert.equal((await api('POST', '/edit', { ...edit, allowShared: true })).status, 200);
    assert.notEqual(fs.readFileSync(path.join(site, shared.file), 'utf8'), hero);

    // Astro として読めなくなる書き換えは、コンパイラの確認で止まる(ファイルは変わらない)
    model = (await api('GET', `/page?file=${encodeURIComponent(page)}`)).data;
    const before = fs.readFileSync(path.join(site, page), 'utf8');
    const bad = await api('POST', '/prop', { file: page, rev: model.rev, item: model.groups[0].items[0].id, prop: 'tone', value: '"><' });
    assert.ok(bad.status >= 400);
    assert.equal(fs.readFileSync(path.join(site, page), 'utf8'), before);

    // 保存前に戻すと、すべて元どおり
    const changes = (await api('GET', '/changes')).data.changes;
    assert.deepEqual(changes.map((c) => c.file), ['src/components/Hero.astro', page]);
    assert.equal((await api('POST', '/discard', {})).data.history.dirty, 0);
  } finally {
    server.kill('SIGINT');
    await sleep(3000);
    // 何が起きても、サンプルサイトは元の内容に戻す
    fs.writeFileSync(path.join(site, page), original);
    fs.writeFileSync(path.join(site, 'src/components/Hero.astro'), hero);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.equal(fs.readFileSync(path.join(site, page), 'utf8'), original);
});
