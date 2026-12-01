#!/usr/bin/env node
// くみかえ — Astro ページのブロックの並び順・色・画像を、コードを書かずに変えるためのローカルツール。
//
//   node server.mjs [Astroプロジェクトのフォルダ] [--port 4400] [--dev-port 4321]
//                   [--preview-url http://localhost:4321] [--no-open]
//   node server.mjs <フォルダ> --check [--deep]      対応状況の確認だけして終わる
//   node server.mjs <フォルダ> --shortcut            ダブルクリックで起動できるファイルを作る
//
// このツールは編集対象のプロジェクトとは別のフォルダに置いて使う。プロジェクトの中には何も追加しない
// (保存前の控えや最近開いたフォルダの記録は ~/.kumikae に置く)。
//
// 編集画面は /__kumikae/ 以下にあり、それ以外のアドレスはプロジェクトの astro dev へ中継する。
// 編集画面とプレビューが同じアドレスになるので、プレビュー上の部品をクリックして選べる。

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createProject, findAstroPackage, HttpError } from './lib/project.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
const valueFlags = ['--port', '--dev-port', '--preview-url', '--data-dir', '--compiler-from', '--shortcut-dir'];
const positional = args.filter((a, i) => !a.startsWith('--') && !valueFlags.includes(args[i - 1]));

const port = Number(flag('--port') || 4400);
const devPort = Number(flag('--dev-port') || 4321);
const dataDir = path.resolve(flag('--data-dir') || path.join(os.homedir(), '.kumikae'));
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PREFIX = '/__kumikae/';
const MAX_IMAGE = 15 * 1024 * 1024;

// ---------------------------------------------------------------- 最近開いたプロジェクト

const configFile = path.join(dataDir, 'config.json');
function recent() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')).recent.filter((p) => fs.existsSync(path.join(p, 'src', 'pages'))); } catch { return []; }
}
function remember(root) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ recent: [root, ...recent().filter((p) => p !== root)].slice(0, 8) }, null, 2));
}

// ---------------------------------------------------------------- プレビュー(astro dev)

let project = null;
let preview = { status: 'none', url: null, message: null, attached: false };
let devServer = null;

function get(url, timeout = 700) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// すでに `npm run dev` で動いている開発サーバーを探す
async function findRunningDevServer(root) {
  // Astro 7 は、動いている開発サーバーの場所を .astro/dev.json に書いている
  try {
    const url = JSON.parse(fs.readFileSync(path.join(root, '.astro', 'dev.json'), 'utf8')).url?.replace(/\/$/, '');
    if (url && (await get(`${url}/`, 1500))) return url;
  } catch { /* 無ければ次の方法で探す */ }
  // それ以前: Vite の /@fs/ でこのプロジェクトの package.json を読めるサーバーが、このプロジェクトのもの
  const pkg = path.join(root, 'package.json');
  if (!fs.existsSync(pkg)) return null;
  let name = 'astro';
  try { name = JSON.parse(fs.readFileSync(pkg, 'utf8')).name || name; } catch { /* 名前なし */ }
  const fsPath = `/@fs/${root.split(path.sep).join('/').replace(/^\//, '')}/package.json`;
  for (let p = devPort; p < devPort + 6; p++) {
    for (const host of ['localhost', '127.0.0.1']) {
      const base = `http://${host}:${p}`;
      const res = await get(base + encodeURI(fsPath));
      if (res?.status === 200 && res.body.includes(name)) return base;
    }
  }
  return null;
}

let background = null; // このツールが起動し、裏で動き続けている開発サーバー(終了時に止める)

function stopBackground() {
  if (!background) return;
  spawnSync(process.execPath, [background.bin, 'dev', 'stop'], { cwd: background.root, stdio: 'ignore' });
  background = null;
}

function astroCommand(root) {
  try {
    const pkgFile = findAstroPackage(root);
    const bin = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).bin;
    const file = path.join(path.dirname(pkgFile), typeof bin === 'string' ? bin : bin.astro);
    return fs.existsSync(file) ? file : null;
  } catch { return null; }
}

async function startPreview(root) {
  if (devServer) { const old = devServer; devServer = null; old.kill(); }
  stopBackground();
  const given = flag('--preview-url');
  if (given) { preview = { status: 'ready', url: given.replace(/\/$/, ''), message: null, attached: true }; return; }

  const running = await findRunningDevServer(root);
  if (running) { preview = { status: 'ready', url: running, message: null, attached: true }; return; }

  // astro のコマンド本体(JavaScript)を、このツールと同じ Node.js で直接動かす。
  // node_modules/.bin の起動スクリプトは OS ごとに形が違う(Windows は .cmd)ので使わない
  const bin = astroCommand(root);
  if (!bin) {
    preview = { status: 'unavailable', url: null, attached: false, message: 'このプロジェクトに Astro がインストールされていません。プロジェクトのフォルダで npm install を実行してから、もう一度開いてください。' };
    return;
  }
  preview = { status: 'starting', url: null, message: null, attached: false };
  const child = spawn(process.execPath, [bin, 'dev', '--port', String(devPort)], {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: '0', ASTRO_TELEMETRY_DISABLED: '1' },
  });
  devServer = child;
  let log = '';
  const onData = (chunk) => {
    const text = chunk.toString().replace(/\x1b\[[0-9;]*m/g, '');
    log = (log + text).slice(-2000);
    const m = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+/.exec(text);
    if (m && preview.status !== 'ready' && devServer === child) preview = { status: 'ready', url: m[0], message: null, attached: false };
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => { log += `\n${e.message}`; });
  child.on('exit', async () => {
    if (devServer !== child) return;
    devServer = null;
    // Astro 7 は、開発サーバーを裏で動かしたままコマンドだけ終わることがある。動いていればそのまま使う
    const url = preview.url || (await findRunningDevServer(root));
    if (project?.root === root && url && (await get(`${url}/`, 1500))) {
      const already = /already running/i.test(log);
      preview = { status: 'ready', url, message: null, attached: already };
      if (!already) background = { bin, root };
      return;
    }
    if (project?.root === root) preview = { status: 'unavailable', url: null, attached: false, message: `プレビュー用のサーバーが止まりました。\n${log.trim().split('\n').slice(-6).join('\n')}` };
  });
}

async function openProject(dir) {
  const next = await createProject(path.resolve(String(dir || '').trim().replace(/^~(?=$|[\\/])/, os.homedir())), { dataDir });
  project = next;
  remember(next.root);
  await startPreview(next.root);
  return next;
}

// OS のフォルダ選択ダイアログを出す(パスを手で打たなくて済むように)
function pickFolder() {
  return new Promise((resolve) => {
    const done = (err, out) => resolve(err ? null : String(out).trim().replace(/[\\/]$/, '') || null);
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Astro プロジェクトのフォルダを選んでください")'], done);
    } else if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-STA', '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = "Astro project"; if ($d.ShowDialog() -eq "OK") { [Console]::OutputEncoding = [Text.Encoding]::UTF8; $d.SelectedPath }'], done);
    } else {
      execFile('zenity', ['--file-selection', '--directory'], done);
    }
  });
}

function shutdown() {
  if (devServer) devServer.kill();
  stopBackground();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => devServer?.kill());

const previewTarget = () => {
  if (preview.status !== 'ready') return null;
  const url = new URL(preview.url);
  return url.protocol === 'http:' ? url : null;
};

// ---------------------------------------------------------------- HTTP

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml',
};
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'ファイルが大きすぎます（15MB まで）')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = (await readRaw(req, 2e6)).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, 'リクエストが正しくありません'); }
}

const need = () => { if (!project) throw new HttpError(409, 'プロジェクトが開かれていません'); return project; };

const info = () => ({
  project: project ? { name: project.name, root: project.root.split(path.sep).join('/'), validates: project.validates } : null,
  recent: recent(),
  files: project ? project.listFiles() : [],
  preview: { ...preview, proxied: !!previewTarget() },
  history: project ? project.history() : { undo: null, redo: null, dirty: 0 },
});

const routes = {
  'GET /info': () => info(),
  'GET /ping': () => ({ kumikae: true, root: project ? project.root.split(path.sep).join('/') : null }),
  'POST /open': async (q, body) => { await openProject(body.path); return info(); },
  'POST /pick-folder': async () => ({ path: await pickFolder() }),
  'GET /page': (q) => need().readPage(q.get('file')),
  'GET /search': (q) => need().search({ q: q.get('q'), page: q.get('page') }),
  'GET /changes': () => ({ changes: need().changes() }),
  'POST /save': () => need().save(),
  'POST /discard': () => need().discard(),
  'GET /duplicate': (q) => need().duplicateInfo(q.get('file')),
  'POST /duplicate': (q, body) => need().duplicate(body),
  'GET /report': () => need().report(),
  'GET /parts': async () => ({ parts: await need().listParts() }),
  'POST /add-block': (q, body) => need().addBlock(body),
  'POST /remove-block': (q, body) => need().removeBlock(body),
  'POST /reorder': (q, body) => need().reorder(body),
  'POST /prop': (q, body) => need().setProp(body),
  'POST /edit': (q, body) => need().edit(body),
  'POST /undo': () => need().undo(),
  'POST /redo': () => need().redo(),
};

async function api(req, res, url) {
  const name = url.pathname.slice(PREFIX.length + 'api'.length);
  const q = url.searchParams;
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'このページからは変更できません');
  }

  if (name === '/image' && req.method === 'GET') {
    const file = need().imageFile({ file: q.get('file'), index: q.get('index') });
    res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    return fs.createReadStream(file).pipe(res);
  }
  if (name === '/image' && req.method === 'POST') {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, 'リクエストが正しくありません');
    const data = await readRaw(req, MAX_IMAGE);
    const input = { file: q.get('file'), rev: q.get('rev'), index: q.get('index'), name: q.get('name'), page: q.get('page'), allowShared: q.get('shared') === '1' };
    return send(res, 200, await (q.get('mode') === 'copy' ? need().replaceImage(input, data) : need().overwriteImage(input, data)));
  }

  const handler = routes[`${req.method} ${name}`];
  if (!handler) throw new HttpError(404, '見つかりません');
  let body = null;
  if (req.method === 'POST') {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'リクエストが正しくありません');
    body = await readJson(req);
  }
  return send(res, 200, await handler(q, body));
}

function proxy(req, res) {
  const target = previewTarget();
  if (!target) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('プレビューを準備しています');
  }
  const upstream = http.request({
    hostname: target.hostname, port: target.port, path: req.url, method: req.method,
    headers: { ...req.headers, host: target.host },
  }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  try {
    // 自分のパソコンの中からのアクセスだけを受け付ける
    if (!LOCAL.test(req.headers.host || '')) throw new HttpError(403, 'このアドレスからは使えません');
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith(`${PREFIX}api/`)) return await api(req, res, url);

    if (url.pathname.startsWith(PREFIX)) {
      const name = url.pathname.slice(PREFIX.length) || 'index.html';
      const file = path.join(publicDir, path.normalize(name));
      if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file)) throw new HttpError(404, '見つかりません');
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }

    // アドレスバーから直接開かれたときは編集画面へ。プレビュー枠の中からの読み込みはサイトへ中継する
    if (req.headers['sec-fetch-dest'] === 'document' || url.pathname === PREFIX.slice(0, -1)) {
      res.writeHead(302, { location: PREFIX });
      return res.end();
    }
    return proxy(req, res);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) return res.end();
    send(res, e.status || 500, { error: e.status ? e.message : '処理中に問題が起きました' });
  }
});

// astro dev の自動更新(WebSocket)も中継する
server.on('upgrade', (req, socket, head) => {
  const target = previewTarget();
  if (!target || !LOCAL.test(req.headers.host || '')) return socket.destroy();
  const upstream = net.connect(Number(target.port), target.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      lines.push(`${key}: ${key.toLowerCase() === 'host' ? target.host : req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `\n  ポート ${port} は使用中です。--port で別の番号を指定してください。\n` : e);
  process.exit(1);
});

// --check: 起動せずに、各ファイルがどこまで対応できるかを表示して終わる(コーダー向け)
if (args.includes('--check')) {
  try {
    const target = await createProject(path.resolve(positional[0] || '.'), { dataDir, compilerFrom: flag('--compiler-from') });
    const report = await target.report();
    console.log(`\n  ${target.root}\n  Astro コンパイラでの検証: ${report.compiler ? 'あり' : 'なし（プロジェクトで npm install が必要です）'}\n`);
    console.log('  構造  ブロック  色  文章  画像  ファイル');
    for (const f of report.files) {
      const mark = f.errors ? 'エラー' : f.structure ? '  ○  ' : '  △  ';
      console.log(`  ${mark} ${String(f.blocks).padStart(6)} ${String(f.colors).padStart(5)} ${String(f.texts).padStart(5)} ${String(f.images).padStart(5)}  ${f.file}`);
    }
    const limited = report.files.filter((f) => !f.structure || f.errors);
    console.log(`\n  ○ = 並べ替え・追加・削除まで可能　△ = 色・文章・画像のみ（${limited.length} / ${report.files.length} ファイル）\n`);
    // --deep: 読み取ったすべての箇所を、ファイルには書かずに書き換えてみて確かめる
    if (args.includes('--deep')) {
      const result = await target.stress();
      console.log(`  総当たりの確認: ${result.files} ファイル・${result.checks} か所を試して、問題 ${result.failures.length} 件`);
      for (const f of result.failures.slice(0, 40)) console.log(`    × ${f.file} [${f.kind}] ${f.detail}`);
      console.log('');
      process.exit(result.failures.length ? 2 : 0);
    }
    process.exit(0);
  } catch (e) {
    console.error(`\n  ${e.message}\n`);
    process.exit(1);
  }
}

// --shortcut: このサイトをダブルクリックで開くためのファイルを作って終わる。
// サイトのフォルダの中には作らない(既定はデスクトップ)
if (args.includes('--shortcut')) {
  try {
    if (!positional[0]) throw new Error('サイトのフォルダを指定してください。例: node server.mjs /path/to/site --shortcut');
    const target = await createProject(path.resolve(positional[0]), { dataDir });
    const desktop = path.join(os.homedir(), 'Desktop');
    const dir = path.resolve(flag('--shortcut-dir') || (fs.existsSync(desktop) ? desktop : os.homedir()));
    const inside = path.relative(target.root, dir);
    if (!inside || (!inside.startsWith('..') && !path.isAbsolute(inside))) throw new Error('サイトのフォルダの中には作れません。--shortcut-dir で別の場所を指定してください。');
    if (!fs.existsSync(dir)) throw new Error(`${dir} が見つかりません。`);
    const self = fileURLToPath(import.meta.url);
    const safeName = target.name.replace(/[\\/:*?"<>|]/g, '-');
    const extra = flag('--port') ? ` --port ${port}` : '';
    let file;
    if (process.platform === 'win32') {
      const q = (t) => t.replace(/%/g, '%%');
      file = path.join(dir, `くみかえ-${safeName}.bat`);
      fs.writeFileSync(file, [
        '@echo off',
        'chcp 65001 >nul',
        `set "NODE=${q(process.execPath)}"`,
        'if not exist "%NODE%" set "NODE=node"',
        `"%NODE%" "${q(self)}" "${q(target.root)}"${extra}`,
        'pause',
        '',
      ].join('\r\n'));
    } else {
      const q = (t) => t.replace(/[\\"$`]/g, '\\$&');
      file = path.join(dir, `くみかえ-${safeName}.${process.platform === 'darwin' ? 'command' : 'sh'}`);
      fs.writeFileSync(file, [
        '#!/bin/sh',
        `# くみかえ で「${target.name}」を開きます。この画面は、作業が終わるまで閉じないでください。`,
        `NODE="${q(process.execPath)}"`,
        '[ -x "$NODE" ] || NODE=node',
        `exec "$NODE" "${q(self)}" "${q(target.root)}"${extra}`,
        '',
      ].join('\n'), { mode: 0o755 });
      fs.chmodSync(file, 0o755);
    }
    console.log(`\n  起動用のファイルを作りました:\n  ${file}\n\n  ダブルクリックすると、編集画面が開きます。\n`);
    process.exit(0);
  } catch (e) {
    console.error(`\n  ${e.message}\n`);
    process.exit(1);
  }
}

function openBrowser(address) {
  if (args.includes('--no-open')) return;
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  spawn(opener, process.platform === 'win32' ? ['""', address] : [address], { stdio: 'ignore', shell: process.platform === 'win32', detached: true }).on('error', () => {}).unref();
}

// すでにこのツールが起動していたら、2 つめは立てずに、開いている編集画面を出す(ダブルクリックを 2 回したとき)
{
  const address = `http://localhost:${port}`;
  const res = await get(`http://127.0.0.1:${port}${PREFIX}api/ping`, 1000);
  let running = null;
  try { const pong = JSON.parse(res.body); if (res.status === 200 && pong.kumikae === true) running = pong; } catch { /* 起動していない */ }
  if (running) {
    console.log(`\n  くみかえ は、すでに起動しています。開いている編集画面を表示します。\n  編集画面: ${address}\n  対象:     ${running.root || '（未選択）'}\n`);
    if (positional[0] && running.root && path.resolve(positional[0]).split(path.sep).join('/') !== running.root) {
      console.log('  別のサイトを開くには、編集画面の左上のサイト名を押してください。\n');
    }
    openBrowser(address);
    process.exit(0);
  }
}

if (positional[0]) {
  try {
    await openProject(positional[0]);
  } catch (e) {
    console.error(`\n  ${e.message}\n`);
    process.exit(1);
  }
}

server.listen(port, '127.0.0.1', () => {
  const address = `http://localhost:${port}`;
  console.log(`\n  くみかえ を起動しました\n  編集画面: ${address}\n  対象:     ${project ? project.root : '（編集画面でフォルダを選びます）'}`);
  if (preview.attached) console.log(`  プレビュー: すでに動いている開発サーバー ${preview.url} を使います`);
  console.log('  終了するには Ctrl + C\n');
  openBrowser(address);
});
