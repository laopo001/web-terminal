import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, mkdir, rm, writeFile, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import sharp from 'sharp';
import { createApp } from '../src/server/app.ts';
import type { Config } from '../src/server/config.ts';
import type { TabLayout } from '../src/shared/tabLayout.ts';

// 使用空的 HOME，避免本机 .bashrc（ble.sh、提示符插件等）改写输入输出而影响结果。
const home = await mkdtemp(join(tmpdir(), 'web-terminal-home-'));
process.env.HOME = home;
after(() => rm(home, { recursive: true, force: true }));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'web-terminal-test-'));
  const workspace = join(root, 'workspace'); await mkdir(workspace);
  const config: Config = { host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), uploadDir: join(root, 'uploads'), token: randomUUID(), defaultCwd: workspace, shell: '/bin/bash', machineId: randomUUID(), maxUploadBytes: 20 * 1024 * 1024 };
  let runtime = await createApp(config, { staticFiles: false });
  async function listen() { runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening'); }
  await listen();
  const url = () => `http://127.0.0.1:${(runtime.server.address() as { port: number }).port}`;
  const api = (path: string, init: RequestInit = {}) => fetch(url() + path, { ...init, headers: { Authorization: `Bearer ${config.token}`, ...init.headers } });
  return { root, workspace, config, api, url, get runtime() { return runtime; },
    async reopen() { runtime = await createApp(config, { staticFiles: false }); await listen(); },
    async restart() { await runtime.close(); await this.reopen(); },
    async close() { for (const s of await runtime.sessions.list()) await runtime.sessions.remove(s.id); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  };
}
async function connect(url: string, token: string, id: string, cols = 100, rows = 30) {
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws');
  let output = '', replay = '';
  const messages: any[] = [];
  ws.on('message', raw => { const m = JSON.parse(raw.toString()); messages.push(m); if (m.type === 'output') output += m.data; else if (m.type === 'snapshot') replay += m.data; });
  await once(ws, 'open');
  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('ready timeout')), 5000);
    ws.on('message', raw => { if (JSON.parse(raw.toString()).type === 'ready') { clearTimeout(timeout); resolve(); } });
  });
  ws.send(JSON.stringify({ type: 'auth', protocol: 2, token, sessionId: id, cols, rows }));
  await ready;
  return { ws, messages, get output() { return output; }, get replay() { return replay; }, send(data: string) { ws.send(JSON.stringify({ type: 'input', data })); },
    async waitFor(text: string) {
      const start = Date.now();
      while (!output.includes(text)) { if (Date.now() - start > 5000) throw new Error(`没有收到 ${text}: ${output}`); await new Promise(r => setTimeout(r, 25)); }
    }
  };
}
const until = async (check: () => boolean | Promise<boolean>, message: string, timeout = 10000) => {
  const deadline = Date.now() + timeout;
  while (!await check()) { if (Date.now() > deadline) throw new Error(message); await new Promise(resolve => setTimeout(resolve, 25)); }
};
async function watchSessions(url: string, token: string) {
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws');
  const updates: any[][] = [];
  let layout: TabLayout | null = null;
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'sessions') { updates.push(message.sessions); layout = message.tabLayout; }
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', protocol: 2, token, scope: 'sessions' }));
  const waitFor = async (predicate: (sessions: any[], layout: TabLayout | null) => boolean) => {
    const deadline = Date.now() + 5000;
    while (!updates.length || !predicate(updates.at(-1)!, layout)) {
      if (Date.now() > deadline) throw new Error('会话状态推送超时');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await waitFor(() => true);
  return { ws, updates, waitFor, get layout() { return layout; } };
}

test('服务端导入旧标签布局，同步多端操作，并在重开和重启后保留布局', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  const post = (path: string, body: unknown) => f.api(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const readLayout = async (): Promise<TabLayout | null> => (await (await f.api('/api/tab-layout')).json()).layout;
  const create = async (body: object = {}) => {
    const response = await post('/api/sessions', body);
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
  };
  try {
    const first = await create(), second = await create();
    assert.equal((await post('/api/sessions', { replaceId: first })).status, 409);
    // 首次重启读取升级前的会话文件格式，旧会话仍可用于浏览器布局导入。
    await f.restart();
    const left = await watchSessions(f.url(), f.config.token); sockets.push(left.ws);
    const right = await watchSessions(f.url(), f.config.token); sockets.push(right.ws);
    assert.deepEqual(left.updates[0].map(s => s.id), [first, second]);
    assert.equal(left.layout, null);
    assert.equal(await readLayout(), null);
    assert.equal((await fetch(f.url() + '/api/tab-layout')).status, 401);
    const group = { id: 'work', name: '项目', color: 'blue', collapsed: true, sessionIds: [first] };
    const legacy = { order: ['group:work', `session:${second}`], groups: [group], colors: { [first]: 'pink' } };
    const imported = await post('/api/tab-layout', { type: 'import', layout: legacy });
    assert.equal(imported.status, 200);
    assert.deepEqual((await imported.json()).layout, legacy);
    const duplicate = await post('/api/tab-layout', { type: 'import', layout: { order: [], groups: [] } });
    assert.deepEqual((await duplicate.json()).layout, legacy);
    assert.equal((await post('/api/tab-layout', { type: 'drop' })).status, 400);

    const edits = await Promise.all([
      post('/api/tab-layout', { type: 'color', sessionId: second, color: 'green' }),
      post('/api/tab-layout', { type: 'move', item: { kind: 'session', id: second }, direction: 'first' }),
    ]);
    assert.deepEqual(edits.map(response => response.status), [200, 200]);
    const synced = await readLayout();
    assert.deepEqual(synced, { ...legacy, order: [`session:${second}`, 'group:work'], colors: { [first]: 'pink', [second]: 'green' } });
    await Promise.all([left, right].map(observer => observer.waitFor((_, layout) =>
      layout?.order[0] === `session:${second}` && layout.colors?.[second] === 'green')));
    assert.deepEqual(left.layout, synced);
    assert.deepEqual(right.layout, synced);

    // 会话跨重启继续运行，需先退出才能重新打开。
    const running = await connect(f.url(), f.config.token, first); sockets.push(running.ws);
    running.send('exit\r');
    await right.waitFor(list => list.some(s => s.id === first && !s.running));
    const reopened = await create({ replaceId: first });
    const inherited = { ...synced, groups: [{ ...group, sessionIds: [reopened] }], colors: { [reopened]: 'pink', [second]: 'green' } };
    await right.waitFor((list, layout) => !list.some(s => s.id === first) && layout?.colors?.[reopened] === 'pink');
    assert.deepEqual(right.layout, inherited);
    await f.restart();
    assert.deepEqual(await readLayout(), inherited);
    const reconnected = await watchSessions(f.url(), f.config.token); sockets.push(reconnected.ws);
    assert.deepEqual(reconnected.layout, inherited);
    assert.equal((await f.api(`/api/sessions/${reopened}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await readLayout(), { order: [`session:${second}`], groups: [], colors: { [second]: 'green' } });
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('后端统一推送运行与输出状态，未打开终端的设备和重连设备保持一致', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const first = await watchSessions(f.url(), f.config.token), second = await watchSessions(f.url(), f.config.token);
    sockets.push(first.ws, second.ws);
    assert.deepEqual(first.updates[0], []);
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    await Promise.all([first.waitFor(list => list.some(s => s.id === id && s.running)), second.waitFor(list => list.some(s => s.id === id && s.running))]);
    await first.waitFor(list => list.some(s => s.id === id && !s.outputActive));
    // 状态订阅不占用 PTY 连接、尺寸控制权或修改默认尺寸。
    const session = f.runtime.sessions.get(id);
    assert.equal(session.clients.size, 0); assert.equal(session.controller, undefined);
    assert.equal(session.screen.terminal.cols, 100);
    const terminal = await connect(f.url(), f.config.token, id);
    sockets.push(terminal.ws);
    first.updates.length = 0; second.updates.length = 0;
    terminal.send("sleep 1.2; for i in 1 2 3 4 5 6 7 8; do printf 'background-%s\\n' \"$i\"; sleep .2; done\r");
    await first.waitFor(list => list.some(s => s.id === id && s.outputActive));
    terminal.ws.terminate();
    await Promise.all([first.waitFor(list => list.some(s => s.id === id && !s.outputActive)), second.waitFor(list => list.some(s => s.id === id && !s.outputActive))]);
    // 清除输入回显的活动，验证脱离所有终端客户端后的真实后台输出。
    first.updates.length = 0; second.updates.length = 0;
    await Promise.all([first.waitFor(list => list.some(s => s.id === id && s.outputActive)), second.waitFor(list => list.some(s => s.id === id && s.outputActive))]);
    assert.equal(session.clients.size, 0);
    const reconnected = await watchSessions(f.url(), f.config.token); sockets.push(reconnected.ws);
    assert.equal(reconnected.updates[0].find(s => s.id === id).outputActive, true);
    assert.equal((await (await f.api('/api/sessions')).json()).find((s: any) => s.id === id).outputActive, true);
    await Promise.all([first.waitFor(list => list.some(s => s.id === id && !s.outputActive)), second.waitFor(list => list.some(s => s.id === id && !s.outputActive))]);
    assert.deepEqual(first.updates.at(-1), second.updates.at(-1));
    const idleReconnect = await watchSessions(f.url(), f.config.token); sockets.push(idleReconnect.ws);
    assert.equal(idleReconnect.updates[0].find(s => s.id === id).outputActive, false);
    const exiting = await connect(f.url(), f.config.token, id); sockets.push(exiting.ws);
    exiting.send('exit\r');
    await Promise.all([first.waitFor(list => list.some(s => s.id === id && !s.running && !s.outputActive)), second.waitFor(list => list.some(s => s.id === id && !s.running && !s.outputActive))]);
    first.updates.length = 0; second.updates.length = 0;
    await f.api(`/api/sessions/${id}`, { method: 'DELETE' });
    await Promise.all([first.waitFor(list => !list.some(s => s.id === id)), second.waitFor(list => !list.some(s => s.id === id))]);
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('原生进度独立于输出活动，无 PTY 客户端和重连时仍同步，退出时清除', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const observer = await watchSessions(f.url(), f.config.token); sockets.push(observer.ws);
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const terminal = await connect(f.url(), f.config.token, id); sockets.push(terminal.ws);
    terminal.send("printf '\\033]9;4;1;35\\a'\r");
    await observer.waitFor(list => list.some(s => s.id === id && s.progress?.state === 1 && s.progress.value === 35));
    terminal.ws.terminate();
    await observer.waitFor(list => list.some(s => s.id === id && s.progress?.value === 35 && !s.outputActive));
    assert.equal(f.runtime.sessions.get(id).clients.size, 0);
    const reconnected = await watchSessions(f.url(), f.config.token); sockets.push(reconnected.ws);
    assert.deepEqual(reconnected.updates[0].find(s => s.id === id).progress, { state: 1, value: 35 });
    assert.deepEqual((await (await f.api('/api/sessions')).json()).find((s: any) => s.id === id).progress, { state: 1, value: 35 });
    const resumed = await connect(f.url(), f.config.token, id); sockets.push(resumed.ws);
    resumed.send("printf '\\033]9;4;0\\a'\r");
    await observer.waitFor(list => list.some(s => s.id === id && !s.progress));
    resumed.send("printf '\\033]9;4;3\\a'\r");
    await observer.waitFor(list => list.some(s => s.id === id && s.progress?.state === 3 && !s.outputActive));
    resumed.send('exit\r');
    await observer.waitFor(list => list.some(s => s.id === id && !s.running && !s.progress && !s.outputActive));
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('会话状态订阅需鉴权且不能写入终端，重启后恢复标题和前台命令，不误报输出', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const wrong = new WebSocket(f.url().replace('http', 'ws') + '/ws'); sockets.push(wrong);
    await once(wrong, 'open'); const rejected = once(wrong, 'close');
    wrong.send(JSON.stringify({ type: 'auth', protocol: 2, token: 'wrong', scope: 'sessions' }));
    assert.equal((await rejected)[0], 4401);
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const observer = await watchSessions(f.url(), f.config.token); sockets.push(observer.ws);
    const closed = once(observer.ws, 'close');
    observer.ws.send(JSON.stringify({ type: 'input', data: 'exit\r' }));
    assert.equal((await closed)[0], 4404);
    assert.equal((await f.runtime.sessions.current(id)).running, true);
    const terminal = await connect(f.url(), f.config.token, id); sockets.push(terminal.ws);
    const beforeRestart = await watchSessions(f.url(), f.config.token); sockets.push(beforeRestart.ws);
    terminal.send("printf '\\033]0;重启前标题\\a'; exec sleep 30\r");
    await beforeRestart.waitFor(list => list.some(s => s.id === id && s.title === '重启前标题' && s.processName === 'sleep'));
    await f.restart();
    const restored = await watchSessions(f.url(), f.config.token); sockets.push(restored.ws);
    const info = restored.updates[0].find(s => s.id === id);
    assert.equal(info.running, true); assert.equal(info.outputActive, false);
    assert.equal(info.title, '重启前标题'); assert.equal(info.processName, 'sleep');
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('认证、文件上传和真实内容预览，支持上级目录与符号链接', async () => {
  const f = await fixture();
  try {
    assert.equal((await fetch(f.url() + '/api/sessions')).status, 401);
    assert.equal((await fetch(f.url() + '/api/auth', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await f.api('/api/auth')).status, 200);
    const created = await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '测试终端' }) });
    assert.equal(created.status, 201); const { id } = await created.json();
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#48bb78' } }).png().toBuffer();
    const form = new FormData(); form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), '截图.png');
    const uploaded = await f.api(`/api/sessions/${id}/uploads`, { method: 'POST', body: form });
    assert.equal(uploaded.status, 201); const image = await uploaded.json();
    assert.equal(dirname(image.path), f.config.uploadDir);
    assert.match(basename(image.path), /^[a-f0-9]{12}\.png$/);
    assert.equal(image.width, 64); assert.equal(image.height, 32);
    assert.equal((await stat(image.path)).mode & 0o777, 0o600);
    const endpoint = `/api/sessions/${id}/files/`;
    const meta = await (await f.api(endpoint + 'meta?path=' + encodeURIComponent(image.path))).json();
    assert.equal(meta.isImage, true);
    const original = await f.api(endpoint + 'content?path=' + encodeURIComponent(image.path));
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), png);
    const preview = await f.api(endpoint + 'content?thumbnail=1&path=' + encodeURIComponent(image.path));
    assert.equal(preview.headers.get('content-type'), 'image/webp');
    assert.equal((await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).width, 64);
    await writeFile(join(f.root, 'outside.txt'), 'outside');
    await symlink(join(f.root, 'outside.txt'), join(f.workspace, 'escape.txt'));
    assert.equal((await f.api(endpoint + 'meta?path=escape.txt')).status, 200);
    assert.equal((await f.api(endpoint + 'meta?path=../outside.txt')).status, 200);
    assert.equal(await (await f.api(endpoint + 'content?path=../outside.txt')).text(), 'outside');
    assert.equal((await f.api(endpoint + 'meta?path=missing.png')).status, 404);
    const forged = new FormData(); forged.append('file', new Blob(['not an image'], { type: 'image/png' }), 'bad.png');
    assert.equal((await f.api(`/api/sessions/${id}/uploads`, { method: 'POST', body: forged })).status, 415);
    await writeFile(join(f.workspace, 'hello.txt'), 'hello');
    const text = await f.api(endpoint + 'content?path=hello.txt');
    assert.match(text.headers.get('content-disposition')!, /attachment/);
    assert.equal(await text.text(), 'hello');
  } finally { await f.close(); }
});

test('短路径图片跨会话不覆盖，重启后按归属清理并兼容旧图片', async () => {
  const f = await fixture();
  try {
    const create = async () => (await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).id as string;
    const first = await create(), second = await create();
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).png().toBuffer();
    const upload = async (id: string) => {
      const form = new FormData(); form.append('file', new Blob([new Uint8Array(png)]), '../同名.png');
      const response = await f.api(`/api/sessions/${id}/uploads`, { method: 'POST', body: form });
      assert.equal(response.status, 201);
      return (await response.json()).path as string;
    };
    const paths = await Promise.all([upload(first), upload(first), upload(second)]);
    assert.equal(new Set(paths).size, 3);
    const legacyFolder = join(f.config.dataDir, 'uploads', first);
    const legacyPath = join(legacyFolder, `${randomUUID()}.png`);
    await writeFile(legacyPath, png);
    const unrelated = join(f.config.uploadDir, 'keep.png'); await writeFile(unrelated, png);
    await f.restart();
    for (const path of [...paths.slice(0, 2), legacyPath]) {
      const response = await f.api(`/api/sessions/${first}/files/content?path=${encodeURIComponent(path)}`);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    }
    assert.equal((await f.api(`/api/sessions/${first}`, { method: 'DELETE' })).status, 200);
    for (const path of [...paths.slice(0, 2), legacyPath, legacyFolder]) await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.ok(await stat(paths[2])); assert.ok(await stat(unrelated));
  } finally { await f.close(); }
});

test('WebSocket token 校验，真实 PTY 输入，断线重连和后端重启都保留 Shell', async () => {
  const f = await fixture();
  try {
    const wrong = new WebSocket(f.url().replace('http', 'ws') + '/ws');
    await once(wrong, 'open');
    const closed = once(wrong, 'close');
    wrong.send(JSON.stringify({ type: 'auth', protocol: 2, token: 'wrong', sessionId: 'none' }));
    assert.equal((await closed)[0], 4401);
    const response = await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { id } = await response.json();
    let terminal = await connect(f.url(), f.config.token, id);
    terminal.send("WT_PROBE=7319; printf 'ready-%s\\n' \"$WT_PROBE\"\r");
    await terminal.waitFor('ready-7319'); terminal.ws.terminate();
    terminal = await connect(f.url(), f.config.token, id);
    terminal.send("printf 'reconnect-%s\\n' \"$WT_PROBE\"\r");
    await terminal.waitFor('reconnect-7319'); terminal.ws.terminate();
    await f.restart();
    assert.equal((await f.runtime.sessions.current(id)).running, true);
    terminal = await connect(f.url(), f.config.token, id);
    assert.match(terminal.replay, /reconnect-7319/);
    terminal.send("printf 'restart-%s\\n' \"$WT_PROBE\"\r");
    await terminal.waitFor('restart-7319'); terminal.ws.terminate();
  } finally { await f.close(); }
});

test('后端停止期间程序继续运行，输出在重启后补上，退出状态同步', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  const create = async () => (await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).id as string;
  try {
    const busy = await create(), exiting = await create();
    const first = await connect(f.url(), f.config.token, busy); sockets.push(first.ws);
    const second = await connect(f.url(), f.config.token, exiting); sockets.push(second.ws);
    first.send('for i in 1 2 3 4 5 6; do echo tick-$i; sleep 0.15; done; touch finished; exec cat -v\r');
    await first.waitFor('tick-1');
    second.send('sleep 0.3; exit 3\r');
    await new Promise(resolve => setTimeout(resolve, 100));
    await f.runtime.close();
    await until(() => stat(join(f.workspace, 'finished')).then(() => true, () => false), '后端停止后程序没有继续运行');
    await f.reopen();
    assert.equal((await f.runtime.sessions.current(exiting)).running, false);
    const restored = await connect(f.url(), f.config.token, busy); sockets.push(restored.ws);
    await until(() => /tick-6/.test(restored.replay + restored.output), '停机期间的输出没有补上');
    assert.equal((restored.replay + restored.output).match(/^tick-3\r?$/gm)?.length ?? 0, 1);
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('重启前后画面一致，大量输出由检查点代替，已应答的终端查询不重复应答', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const before = await connect(f.url(), f.config.token, id, 90, 25); sockets.push(before.ws);
    // 超过检查点间隔的彩色与中文输出，之后查询光标位置；cat -v 会显示多余的应答。
    before.send(`for i in $(seq 40000); do printf '\\033[32m第 %d 行\\033[0m 0123456789012345678901234567890\\n' $i; done; printf '\\033]0;长输出\\a\\033[6n'; echo; echo READY-$((40+2)); exec cat -v\r`);
    await until(() => before.output.includes('READY-42') || before.replay.includes('READY-42'), '输出未完成', 20000);
    await new Promise(resolve => setTimeout(resolve, 300));
    const screen = () => { const s = f.runtime.sessions.get(id).screen; const buffer = s.terminal.buffer.active; return { title: f.runtime.sessions.get(id).info.title, cols: s.terminal.cols, rows: s.terminal.rows, x: buffer.cursorX, y: buffer.cursorY, lines: Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)!.translateToString(true)) }; };
    const expected = screen();
    assert(expected.lines.some(line => line.includes('第 39999 行')));
    // 重复应答会被终端回显，画面随之变化。
    assert.equal(expected.lines.filter(line => /\^\[\[\d+;\d+R/.test(line)).length, 1);
    for (let i = 0; i < 2; i++) {
      await f.restart(); assert.deepEqual(screen(), expected);
      await new Promise(resolve => setTimeout(resolve, 300)); assert.deepEqual(screen(), expected);
    }
    const after = await connect(f.url(), f.config.token, id, 90, 25); sockets.push(after.ws);
    after.send('still-alive\r'); await after.waitFor('still-alive');  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('后端停止时输出超出暂存上限，程序暂停等待，重启后内容完整', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const before = await connect(f.url(), f.config.token, id);
    before.send('stty -echo; sleep 0.3; seq 1 3000000; touch finished; echo ALL-$((1+1))\r');
    await new Promise(resolve => setTimeout(resolve, 100)); before.ws.terminate();
    await f.runtime.close();
    await new Promise(resolve => setTimeout(resolve, 2500));
    await assert.rejects(stat(join(f.workspace, 'finished')), '超出上限后应等待后端');
    await f.reopen();
    const { terminal } = f.runtime.sessions.get(id).screen;
    const lines = () => Array.from({ length: terminal.buffer.active.length }, (_, i) => terminal.buffer.active.getLine(i)!.translateToString(true));
    await until(() => lines().includes('ALL-2'), '恢复后没有继续输出', 30000);
    const numbers = lines().filter(line => /^\d+$/.test(line)).map(Number);
    assert.equal(numbers.at(-1), 3000000); assert(numbers.length > 1900);
    assert(numbers.every((value, index) => index === 0 || value === numbers[index - 1]! + 1));
  } finally { await f.close(); }
});

test('终端服务意外退出时会话标记为结束，仍可新建；没有会话时自动退出', async () => {
  const f = await fixture();
  const hostPid = async () => Number(/^pid: (\d+)/m.exec(await readFile(join(f.config.dataDir, 'pty-host.yaml'), 'utf8'))![1]);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const create = async () => (await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).id as string;
  try {
    const first = await create(), crashed = await hostPid();
    assert.equal((await stat(join(f.config.dataDir, 'pty-host.yaml'))).mode & 0o777, 0o600);
    process.kill(crashed, 'SIGKILL');
    await until(async () => !(await f.runtime.sessions.current(first)).running, '会话没有标记为结束');
    const second = await create(), pid = await hostPid();
    assert.notEqual(pid, crashed);
    assert.equal((await f.runtime.sessions.current(second)).running, true);
    for (const id of [first, second]) await f.runtime.sessions.remove(id);
    assert(alive(pid));
    await f.runtime.close();
    await until(() => !alive(pid), '没有会话时终端服务没有退出');
    await f.reopen();
  } finally { await f.close(); }
});

test('目录选择器支持上级目录、符号链接及在目录外创建会话', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.workspace, '子目录'));
    await writeFile(join(f.workspace, 'file.txt'), 'text');
    await symlink(f.root, join(f.workspace, 'outside'));
    assert.equal((await fetch(f.url() + '/api/directories')).status, 401);
    const listing = await (await f.api('/api/directories')).json();
    assert.equal(listing.path, f.workspace);
    assert.equal(listing.parent, f.root);
    assert.deepEqual(listing.entries, [{ name: 'outside', path: f.root }, { name: '子目录', path: join(f.workspace, '子目录') }].sort((a, b) => a.name.localeCompare(b.name)));
    const nested = await (await f.api('/api/directories?path=' + encodeURIComponent(join(f.workspace, '子目录')))).json();
    assert.equal(nested.parent, f.workspace);
    assert.equal((await f.api('/api/directories?path=' + encodeURIComponent(f.root))).status, 200);
    assert.equal((await f.api('/api/directories?path=' + encodeURIComponent(join(f.workspace, 'outside')))).status, 200);
    const created = await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: f.root }) });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).cwd, f.root);
  } finally { await f.close(); }
});

test('多窗口共享快照，仅控制窗口改变 PTY 尺寸，主动接管后同步', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const first = await connect(f.url(), f.config.token, id, 100, 30);
    first.send("printf '\\033[2J\\033[HREMOVED\\033[2J\\033[3J\\033[HCUR%s\\n' RENT\r"); await first.waitFor('CURRENT');
    const second = await connect(f.url(), f.config.token, id, 40, 12);
    const snapshot = second.messages.find(m => m.type === 'snapshot');
    assert.equal(snapshot.cols, 100); assert.equal(snapshot.rows, 30); assert.equal(snapshot.controller, false);
    assert(!snapshot.data.includes('REMOVED')); assert(snapshot.data.includes('CURRENT'));
    second.ws.send(JSON.stringify({ type: 'resize', cols: 45, rows: 13 }));
    second.send("printf 'size:%s\\n' \"$(stty size)\"\r"); await second.waitFor('size:30 100');
    second.ws.send(JSON.stringify({ type: 'claim', cols: 45, rows: 13 }));
    second.send("printf 'claimed:%s\\n' \"$(stty size)\"\r"); await second.waitFor('claimed:13 45'); await first.waitFor('claimed:13 45');
    assert(first.messages.some(m => m.type === 'snapshot' && m.cols === 45 && m.rows === 13));
    first.ws.terminate(); second.ws.terminate();
  } finally { await f.close(); }
});

test('OSC 标题按分块解析，前台命令和目录可查询', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const terminal = await connect(f.url(), f.config.token, id);
    await mkdir(join(f.workspace, 'nested'));
    terminal.send("cd nested; printf '\\033]2;测试对话'; printf '标题\\007'; sleep 10\r");
    const deadline = Date.now() + 3000;
    let info;
    do { info = await f.runtime.sessions.current(id); if (info.title === '测试对话标题' && info.processName?.endsWith('sleep')) break; await new Promise(r => setTimeout(r, 25)); } while (Date.now() < deadline);
    assert.equal(info.title, '测试对话标题'); assert.match(info.processName!, /sleep$/); assert.equal(info.cwd, join(f.workspace, 'nested'));
    terminal.ws.terminate();
  } finally { await f.close(); }
});

test('服务端按实时粘贴模式生成输入，图片路径不自动提交', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const terminal = await connect(f.url(), f.config.token, id);
    // 用原始模式读字节，验证发送协议，避免依赖 Shell 的粘贴提示。
    const program = `import os,tty; tty.setraw(0); os.write(1,b'\\x1b[?2004hRAW_'+b'READY'); data=b''\nwhile not data.endswith(b'\\r'): data+=os.read(0,1024)\nos.write(1,b'\\r\\nBYTES:'+data.hex().encode()+b'\\r\\n')`;
    terminal.send(`python3 -c ${"'" + program.replaceAll("'", "'\\''") + "'"}\r`);
    await terminal.waitFor('RAW_READY');
    terminal.ws.send(JSON.stringify({ type: 'paste', text: '/tmp/image.png', submit: false }));
    terminal.ws.send(JSON.stringify({ type: 'paste', text: '描述图片', submit: true }));
    const expected = Buffer.from('\x1b[200~/tmp/image.png\x1b[201~\x1b[200~描述图片\x1b[201~\r').toString('hex');
    await terminal.waitFor('BYTES:' + expected); terminal.ws.terminate();
  } finally { await f.close(); }
});

test('cd 到其他目录并运行前台子进程时，实时同步 cwd 且相对路径支持回退解析', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const dirA = f.workspace;
    const dirB = join(f.root, 'other-dir');
    await mkdir(join(dirB, 'nested'), { recursive: true });
    await writeFile(join(dirA, 'only-a.txt'), 'from-a');
    await writeFile(join(dirA, 'shared.txt'), 'shared-a');
    await writeFile(join(dirB, 'nested', 'only-b.txt'), 'from-b');
    await writeFile(join(dirB, 'shared.txt'), 'shared-b');

    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const observer = await watchSessions(f.url(), f.config.token); sockets.push(observer.ws);
    const terminal = await connect(f.url(), f.config.token, id); sockets.push(terminal.ws);

    const started = Date.now();
    terminal.send(`cd ${JSON.stringify(dirB)} && sleep 10\r`);
    await observer.waitFor(list => list.some(s => s.id === id && s.cwd === dirB && s.processName?.endsWith('sleep')));
    assert.ok(Date.now() - started < 3000, 'cd 后应在远短于 5 秒轮询间隔内推送最新 cwd');

    const endpoint = `/api/sessions/${id}/files/`;
    // 1. 不传 base（如 snapshot/重绘回退）：直接使用当前目录 dirB
    const noBaseMeta = await f.api(endpoint + 'meta?path=' + encodeURIComponent('nested/only-b.txt'));
    assert.equal(noBaseMeta.status, 200);
    assert.equal((await noBaseMeta.json()).path, join(dirB, 'nested', 'only-b.txt'));

    // 2. 传入旧目录 base=dirA 请求仅在新目录 dirB 存在的文件：自动回退到 dirB
    const fallbackMeta = await f.api(endpoint + 'meta?path=' + encodeURIComponent('nested/only-b.txt') + '&base=' + encodeURIComponent(dirA));
    assert.equal(fallbackMeta.status, 200);
    assert.equal((await fallbackMeta.json()).path, join(dirB, 'nested', 'only-b.txt'));

    // 3. 传入旧目录 base=dirA 请求仅在旧目录存在的历史文件：优先命中 dirA
    const historyMeta = await f.api(endpoint + 'meta?path=' + encodeURIComponent('only-a.txt') + '&base=' + encodeURIComponent(dirA));
    assert.equal(historyMeta.status, 200);
    assert.equal((await historyMeta.json()).path, join(dirA, 'only-a.txt'));

    // 4. 两个目录都有同名文件时，带旧 base 命中旧目录，无 base 或新 base 命中新目录
    const sharedOld = await f.api(endpoint + 'content?path=shared.txt&base=' + encodeURIComponent(dirA));
    assert.equal(await sharedOld.text(), 'shared-a');
    const sharedNew = await f.api(endpoint + 'content?path=shared.txt');
    assert.equal(await sharedNew.text(), 'shared-b');
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('大量输出合并推送且内容完整有序，跟不上的客户端不断线并用快照追上', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const fast = await connect(f.url(), f.config.token, id); sockets.push(fast.ws);
    const slow = await connect(f.url(), f.config.token, id); sockets.push(slow.ws);
    let closed = false;
    slow.ws.on('close', () => { closed = true; });
    const until = async (done: () => boolean, message: string) => {
      const deadline = Date.now() + 30_000;
      while (!done()) { assert(Date.now() < deadline, message); await new Promise(r => setTimeout(r, 20)); }
    };
    slow.ws.pause();
    fast.send("seq -f 'line-%.0f-padding-padding-padding' 400000; echo FIN_$((40+2))\r");
    await until(() => fast.output.includes('FIN_42'), '输出没有完成');
    const lines = [...fast.output.matchAll(/line-(\d+)-/g)].map(match => Number(match[1]));
    assert.equal(lines.length, 400000);
    assert(lines.every((value, index) => value === index + 1));
    const client = [...f.runtime.sessions.get(id).clients.values()][1]!;
    assert.equal(client.lagging, true);
    slow.ws.resume();
    await until(() => slow.replay.includes('FIN_42'), '慢客户端没有收到追赶快照');
    assert.equal(closed, false); assert.equal(client.lagging, false);
    slow.send("echo AGAIN_$((1+1))\r");
    await slow.waitFor('AGAIN_2');
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('超过 128 KB 的草稿完整送达，连接保持', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const terminal = await connect(f.url(), f.config.token, id);
    terminal.send("python3 -c \"import os,tty; tty.setraw(0); os.write(1,b'RAW_'+b'READY'); n=0; b=b''\nwhile not b.endswith(b'\\r'): b=os.read(0,65536); n+=len(b)\nos.write(1,b'COUNT:'+str(n).encode()+b';')\"\r");
    await terminal.waitFor('RAW_READY');
    terminal.ws.send(JSON.stringify({ type: 'paste', text: '中'.repeat(200_000), submit: true }));
    await terminal.waitFor('COUNT:600001;');
    assert.equal(terminal.ws.readyState, WebSocket.OPEN); terminal.ws.terminate();
  } finally { await f.close(); }
});

test('标题动画合并推送，最终状态不丢失', async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const observer = await watchSessions(f.url(), f.config.token); sockets.push(observer.ws);
    const terminal = await connect(f.url(), f.config.token, id); sockets.push(terminal.ws);
    observer.updates.length = 0;
    terminal.send("for i in $(seq 100); do printf '\\033]2;frame-%s\\007' $i; sleep .01; done\r");
    await observer.waitFor(list => list.some(s => s.id === id && s.title === 'frame-100'));
    const titles = new Set(observer.updates.map(list => list.find(s => s.id === id).title));
    assert(titles.size < 60, `推送了 ${titles.size} 个标题`);
  } finally { for (const socket of sockets) socket.terminate(); await f.close(); }
});

test('WebSocket 与 HTTP 共用登录失败限制', async () => {
  const f = await fixture();
  try {
    const attempt = async (token: string) => {
      const ws = new WebSocket(f.url().replace('http', 'ws') + '/ws');
      await once(ws, 'open');
      ws.send(JSON.stringify({ type: 'auth', protocol: 2, token, scope: 'sessions' }));
      const [code] = await once(ws, 'close');
      return code;
    };
    for (let i = 0; i < 30; i++) assert.equal(await attempt('wrong'), 4401);
    // 1013 会退避重连；不能用 4401，否则客户端会清除有效 token。
    assert.equal(await attempt(f.config.token), 1013);
    assert.equal((await f.api('/api/auth')).status, 429);
  } finally { await f.close(); }
});

test('下载空文件和仍在增长的文件，错误信息区分会话与文件', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.api('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const content = (path: string) => f.api(`/api/sessions/${id}/files/content?path=${path}`);
    await writeFile(join(f.workspace, 'empty.txt'), '');
    const empty = await content('empty.txt');
    assert.equal(empty.status, 200); assert.equal(await empty.text(), '');
    const log = join(f.workspace, 'grow.log'), size = 8 * 1024 * 1024;
    await writeFile(log, Buffer.alloc(size, 'a'));
    const growing = await content('grow.log');
    await appendFile(log, Buffer.alloc(1024 * 1024, 'b'));
    const body = await growing.text();
    assert.equal(body.length, size); assert(!body.includes('b'));
    assert.deepEqual(await (await f.api(`/api/sessions/${randomUUID()}/files/meta?path=a`)).json(), { error: '会话不存在' });
    assert.deepEqual(await (await f.api(`/api/sessions/${id}/files/meta?path=missing`)).json(), { error: '文件或目录不存在' });
  } finally { await f.close(); }
});

test('静态资源压缩并长期缓存，首页每次校验，缺失资源返回 404', async () => {
  const root = await mkdtemp(join(tmpdir(), 'web-terminal-static-'));
  const staticDir = join(root, 'dist');
  await mkdir(join(staticDir, 'assets'), { recursive: true });
  await writeFile(join(staticDir, 'index.html'), '<title>首页</title>');
  await writeFile(join(staticDir, 'assets', 'app-hash.js'), 'export {};'.repeat(1000));
  const runtime = await createApp({ host: '127.0.0.1', port: 0, dataDir: join(root, 'data'), uploadDir: join(root, 'uploads'), token: 'token', defaultCwd: root, shell: '/bin/bash', machineId: 'static', maxUploadBytes: 1024 }, { staticDir });
  try {
    runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
    const url = `http://127.0.0.1:${(runtime.server.address() as { port: number }).port}`;
    const asset = await fetch(url + '/assets/app-hash.js');
    assert.equal(asset.headers.get('content-encoding'), 'gzip');
    assert.match(asset.headers.get('cache-control')!, /max-age=31536000, immutable/);
    assert.equal((await asset.text()).length, 10000);
    assert.equal((await fetch(url + '/assets/old-hash.js')).status, 404);
    for (const path of ['/', '/any/route']) {
      const page = await fetch(url + path);
      assert.equal(page.status, 200); assert.equal(page.headers.get('cache-control'), 'public, max-age=0');
      assert.match(await page.text(), /首页/);
    }
  } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
});
