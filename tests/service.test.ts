import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { parse, stringify } from 'yaml';
import { probeService } from '../src/service/probe.ts';
import { ensureService, ServiceNotInstalledError } from '../src/service/client.ts';
import { processStamp } from '../src/service/process.ts';
import { serviceName, serviceProtocol } from '../src/shared/service.ts';

const execute = promisify(execFile);

async function listening(server: ReturnType<typeof createServer> | ReturnType<typeof createTcpServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function unusedUrl() {
  const server = createServer(); const url = await listening(server);
  await new Promise<void>(done => server.close(() => done())); return url;
}

test('检测区分正确身份、协议不兼容、占用端口与停止，不需要登录 token', async () => {
  let body: unknown = { service: serviceName, protocol: serviceProtocol, version: '0.1.2', instanceId: 'test', pid: process.pid, managed: true };
  const server = createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); });
  const url = await listening(server);
  try {
    assert.equal((await probeService(url)).kind, 'ready');
    body = { ...(body as object), protocol: 999 };
    assert.equal((await probeService(url)).kind, 'incompatible');
    body = { service: 'another-service' };
    assert.equal((await probeService(url)).kind, 'conflict');
  } finally { await new Promise<void>(done => server.close(() => done())); }
  assert.equal((await probeService(url)).kind, 'stopped');
});

test('端口接受连接但不响应时不当作服务未启动，也不执行 CLI', async () => {
  const sockets = new Set<import('node:net').Socket>();
  const server = createTcpServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const url = await listening(server);
  try { assert.equal((await probeService(url, 100)).kind, 'unreachable'); }
  finally { for (const socket of sockets) socket.destroy(); await new Promise<void>(done => server.close(() => done())); }
});

test('WSL 本地端口连接超时：空闲端口视为停止，占用和远程端口仍拒绝启动', { skip: process.platform !== 'linux' }, async () => {
  const available = await unusedUrl();
  const server = createTcpServer(socket => socket.destroy());
  const occupied = await listening(server);
  const fetchMock = mock.method(globalThis, 'fetch', async () => { throw new Error('network timeout'); });
  const connectMock = mock.method(net, 'connect', () => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit('error', Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' })));
    return socket;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await probeService(available, 100)).kind, 'stopped');
    assert.equal((await probeService(available.replace('127.0.0.1', 'localhost'), 100)).kind, 'stopped');
    assert.equal((await probeService(occupied, 100)).kind, 'unreachable');
    await assert.rejects(ensureService(occupied, { cliPath: '/missing/web-terminal' }), /无法访问/);
    assert.equal((await probeService('http://192.0.2.1:3840', 100)).kind, 'unreachable');
  } finally {
    fetchMock.mock.restore(); connectMock.mock.restore(); syncBuiltinESMExports();
    await new Promise<void>(done => server.close(() => done()));
  }
});

test('客户端报告未安装，拒绝在不受信任工作区启动', async () => {
  const url = await unusedUrl();
  await assert.rejects(ensureService(url, { cliPath: '/missing/web-terminal', runtime: 'native' }), error => error instanceof ServiceNotInstalledError && error.installCommand.includes(serviceName));
  await assert.rejects(ensureService(url, { allowStart: false }), /信任/);
});

test('真实 CLI：从任意目录启动、并发复用、重启、挂起恢复、拒绝错误 PID，最后停止', { timeout: 60000 }, async () => {
  await mkdir('.data', { recursive: true });
  const root = await mkdtemp(resolve('.data/service-test-'));
  const output = join(root, 'dist-server/cli.js');
  await build({ entryPoints: { cli: 'src/cli.ts', 'pty-host': 'src/ptyHost/main.ts' }, outdir: join(root, 'dist-server'), splitting: true, bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', logLevel: 'silent' });
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist/index.html'), '<!doctype html><title>CLI package fixture</title>');
  const home = join(root, 'home');
  await mkdir(home);
  const customConfig = join(root, 'custom.yaml');
  await writeFile(customConfig, stringify({ host: '0.0.0.0', port: 1, defaultCwd: root, shell: '/bin/bash', dataDir: 'custom-data' }));
  const url = await unusedUrl();
  const env: NodeJS.ProcessEnv = { ...process.env, WEB_TERMINAL_HOME: home };
  delete env.WEB_TERMINAL_CONFIG;
  delete env.WEB_TERMINAL_DATA_DIR;
  delete env.HOST;
  delete env.WEB_TERMINAL_TOKEN;
  const otherLoopbackUrl = url.replace('127.0.0.1', '127.0.0.2');
  const assertWildcardListener = async (instanceId: string) => {
    const response = await fetch(`${otherLoopbackUrl}/health`, { signal: AbortSignal.timeout(3000) });
    assert.equal((await response.json()).instanceId, instanceId);
  };
  const cli = (action: string, args: string[] = []) => execute(process.execPath, [output, action, '--url', url, ...args], { cwd: home, env, timeout: 25000 });
  const identity = async () => { const status = await probeService(url); assert.equal(status.kind, 'ready'); if (status.kind !== 'ready') throw new Error('not ready'); return status.identity; };
  let suspended = 0;
  let innocent: ReturnType<typeof spawn> | undefined;
  let standalone: ReturnType<typeof spawn> | undefined;
  try {
    const versions = JSON.parse((await execute(process.execPath, [output, '--version'])).stdout);
    assert.equal(versions.service, serviceName);
    const [first, second] = await Promise.all([cli('start', ['--config', customConfig]), cli('start', ['--config', customConfig])]);
    assert.equal(JSON.parse(first.stdout).identity.instanceId, JSON.parse(second.stdout).identity.instanceId);
    const initial = await identity();
    await assertWildcardListener(initial.instanceId);
    const page = await fetch(url); assert.match(await page.text(), /CLI package fixture/);
    assert.equal((await fetch(url + '/api/sessions')).status, 401);
    const paths = join(home, 'servers', new URL(url).port);
    const tokenBefore = parse(await readFile(customConfig, 'utf8')).token;
    assert.equal(typeof tokenBefore, 'string');
    assert.equal((await fetch(url + '/api/sessions', { headers: { Authorization: `Bearer ${tokenBefore}` } })).status, 200);
    const sessionsApi = async (init?: RequestInit) => (await fetch(url + '/api/sessions', { ...init, headers: { Authorization: `Bearer ${tokenBefore}`, 'Content-Type': 'application/json' } })).json();
    const session = await sessionsApi({ method: 'POST', body: '{}' });
    const running = async () => (await sessionsApi()).find((item: { id: string }) => item.id === session.id)?.running;
    await cli('restart');
    assert.equal(await running(), true);
    const restarted = await identity();
    assert.notEqual(restarted.instanceId, initial.instanceId);
    await assertWildcardListener(restarted.instanceId);
    assert.equal(parse(await readFile(customConfig, 'utf8')).token, tokenBefore);
    assert.equal(await processStamp(initial.pid), undefined);
    if (process.platform === 'linux') {
      suspended = restarted.pid;
      process.kill(suspended, 'SIGSTOP');
      assert.equal((await probeService(url, 100)).kind, 'unreachable');
      await cli('restart');
      assert.notEqual((await identity()).pid, suspended);
      suspended = 0;
    }
    // 突然关机/强制退出不会清理状态文件和锁，下次启动应校验失效 PID 后恢复。
    const crashed = await identity();
    process.kill(crashed.pid, 'SIGKILL');
    for (let i = 0; i < 100 && await processStamp(crashed.pid); i++) await new Promise(done => setTimeout(done, 10));
    assert.equal(await processStamp(crashed.pid), undefined);
    const staleState = await readFile(join(paths, 'server.yaml'), 'utf8');
    assert.match(staleState, new RegExp(`pid: ${crashed.pid}`));
    await writeFile(join(paths, 'manager.lock'), stringify({ pid: crashed.pid, stamp: 'previous-boot' }));
    await cli('start');
    assert.notEqual((await identity()).instanceId, crashed.instanceId);
    assert.equal(parse(await readFile(customConfig, 'utf8')).token, tokenBefore);
    // 后端崩溃、停止后再启动，会话都继续运行；--all 才结束。
    assert.equal(await running(), true);
    assert.match((await cli('stop')).stderr, /1 个终端会话仍在后台运行/);
    await cli('start', ['--config', customConfig]);
    assert.equal(await running(), true);
    await assert.rejects(cli('start', ['--all']), /--all/);
    await cli('restart', ['--all']);
    assert.equal(await running(), false);
    await sessionsApi({ method: 'POST', body: '{}' });
    await cli('stop', ['--all']);
    await assert.rejects(readFile(join(paths, 'pty-host.yaml')), /ENOENT/);
    assert.equal((await probeService(url)).kind, 'stopped');
    // VS Code 插件不传 --config；默认管理目录中的监听配置同样生效。
    await writeFile(join(home, 'config.yaml'), stringify({ host: '0.0.0.0' }));
    await cli('start');
    await assertWildcardListener((await identity()).instanceId);
    const sharedToken = parse(await readFile(join(home, 'config.yaml'), 'utf8')).token;
    await cli('stop');
    // 源码入口默认读取同一全局配置，并使用 CLI 已保存的密码登录。
    standalone = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/server/index.ts')], {
      cwd: root, env: { ...env, PORT: new URL(url).port }, stdio: 'ignore',
    });
    await once(standalone, 'spawn');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await probeService(url, 100)).kind !== 'ready') await new Promise(done => setTimeout(done, 25));
    const sourceIdentity = await identity();
    assert.equal(sourceIdentity.managed, false);
    await assertWildcardListener(sourceIdentity.instanceId);
    assert.equal((await fetch(url + '/api/sessions', { headers: { Authorization: `Bearer ${sharedToken}` } })).status, 200);
    assert.equal(parse(await readFile(join(home, 'config.yaml'), 'utf8')).token, sharedToken);
    const exited = once(standalone, 'exit');
    standalone.kill();
    await exited;
    standalone = undefined;
    // 故意放入复用 PID 的旧状态；不得停止这个无关进程。
    innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(innocent, 'spawn');
    const statePath = join(paths, 'server.yaml');
    await writeFile(statePath, stringify({ pid: innocent.pid, stamp: 'stale-stamp', instanceId: 'stale', url }));
    await cli('stop');
    assert(await processStamp(innocent.pid!));
  } finally {
    if (suspended) { try { process.kill(suspended, 'SIGCONT'); } catch {} }
    await cli('stop', ['--all']).catch(() => {});
    innocent?.kill();
    if (standalone && standalone.exitCode === null && standalone.signalCode === null) {
      const exited = once(standalone, 'exit');
      standalone.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('占用端口的其他服务不能被 CLI 管理，客户端也不运行启动命令', async () => {
  const server = createServer((_req, res) => { res.end('other application'); });
  const url = await listening(server);
  try {
    await assert.rejects(ensureService(url, { cliPath: '/missing/web-terminal' }), /端口/);
    assert.equal(await (await fetch(url)).text(), 'other application');
  } finally { await new Promise<void>(done => server.close(() => done())); }
});
