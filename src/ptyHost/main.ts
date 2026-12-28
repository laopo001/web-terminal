import { createServer, connect, type Socket } from 'node:net';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as pty from 'node-pty';
import { parse, stringify } from 'yaml';
import { serviceVersion } from '../shared/service.ts';
import { hostSocketPath, hostStateFile, ptyHostProtocol, readMessages, sendMessage, type Checkpoint, type HostRequest, type HostState, type JournalEntry } from './protocol.ts';

/**
 * 终端服务：持有 PTY 并暂存输出，后端重启或崩溃时程序照常运行。
 * 只转发字节，不解析画面，也不涉及网页、登录和会话管理；这些改动不需要重启本进程。
 */
interface Hosted {
  process: pty.IPty; meta: unknown; exitCode?: number; attached: boolean; paused: boolean;
  /** base 加 journal 可重建画面；acked 之前的内容后端已处理并应答过。 */
  base: Checkpoint; journal: JournalEntry[]; seq: number; acked: number;
}
const attachedLimit = 256 * 1024;
const detachedLimit = 8 * 1024 * 1024;
const directory = resolve(process.argv[2] || '.');
mkdirSync(directory, { recursive: true, mode: 0o700 });
process.chdir(directory);
const stateFile = hostStateFile(directory), socketPath = hostSocketPath(directory);
const secret = randomBytes(32).toString('base64url');
const sessions = new Map<string, Hosted>();
let client: Socket | undefined, idleTimer: ReturnType<typeof setTimeout> | undefined;

/** 后端跟不上或未连接且暂存已满时暂停读取，程序会等待，不丢弃输出。 */
function updateFlow(session: Hosted) {
  if (session.exitCode !== undefined) return;
  const limit = session.attached ? attachedLimit : detachedLimit, waiting = session.seq - session.acked;
  if (!session.paused && waiting > limit) { session.paused = true; session.process.pause(); }
  else if (session.paused && waiting < limit / 4) { session.paused = false; session.process.resume(); }
}
function finish(code = 0): never {
  for (const session of sessions.values()) if (session.exitCode === undefined) { try { session.process.kill(); } catch { /* 可能刚退出 */ } }
  try { if ((parse(readFileSync(stateFile, 'utf8')) as HostState).pid === process.pid) rmSync(stateFile, { force: true }); } catch { /* 目录可能已删除 */ }
  if (process.platform !== 'win32') rmSync(socketPath, { force: true });
  process.exit(code);
}
/** 没有会话也没有后端连接时退出，下次使用当前安装的版本启动。 */
function scheduleIdle(delay = 3000) {
  clearTimeout(idleTimer);
  if (!client && !sessions.size) idleTimer = setTimeout(() => finish(), delay);
}
function spawn(message: Extract<HostRequest, { type: 'spawn' }>) {
  const { id, file, args, cwd, cols, rows, env, meta } = message;
  if (sessions.has(id)) throw new Error('终端已存在');
  const child = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env });
  const session: Hosted = { process: child, meta, attached: true, paused: false, base: { cols, rows, data: '' }, journal: [], seq: 0, acked: 0 };
  sessions.set(id, session);
  child.onData(data => {
    session.seq += data.length;
    session.journal.push({ seq: session.seq, data });
    if (client && session.attached) sendMessage(client, { type: 'output', id, data });
    updateFlow(session);
  });
  child.onExit(({ exitCode }) => {
    session.exitCode = exitCode;
    if (client && session.attached) sendMessage(client, { type: 'exit', id, exitCode });
  });
  return child.pid;
}
function handle(socket: Socket, message: HostRequest) {
  if (message.type === 'hello' || message.type === 'shutdown') {
    if (message.secret !== secret) { socket.destroy(); return; }
    if (message.type === 'shutdown') { finish(); }
    if (client) { sendMessage(socket, { type: 'busy' }); socket.end(); return; }
    client = socket; clearTimeout(idleTimer);
    sendMessage(socket, { type: 'welcome', protocol: ptyHostProtocol, version: serviceVersion,
      sessions: [...sessions].map(([id, session]) => ({ id, pid: session.process.pid, meta: session.meta, exited: session.exitCode !== undefined })) });
    return;
  }
  if (socket !== client) { socket.destroy(); return; }
  if (message.type === 'spawn') {
    try { sendMessage(socket, { type: 'reply', req: message.req, value: spawn(message) }); }
    catch (error) { sendMessage(socket, { type: 'reply', req: message.req, error: error instanceof Error ? error.message : String(error) }); }
    return;
  }
  const session = sessions.get(message.id);
  if (message.type === 'name') { sendMessage(socket, { type: 'reply', req: message.req, value: session?.exitCode === undefined ? session?.process.process ?? '' : '' }); return; }
  if (!session) return;
  const running = session.exitCode === undefined;
  switch (message.type) {
    case 'attach': {
      session.attached = true;
      sendMessage(socket, { type: 'replay', id: message.id, seq: session.acked, base: session.base, entries: session.journal.filter(entry => entry.seq <= session.acked) });
      for (const entry of session.journal) if ('data' in entry && entry.seq > session.acked) sendMessage(socket, { type: 'output', id: message.id, data: entry.data });
      if (session.exitCode !== undefined) sendMessage(socket, { type: 'exit', id: message.id, exitCode: session.exitCode });
      updateFlow(session);
      break;
    }
    case 'write': if (running) session.process.write(message.data); break;
    case 'resize': {
      if (running) session.process.resize(message.cols, message.rows);
      // 按后端处理到的位置记录，重放时折行与原来一致。
      const index = session.journal.findIndex(entry => entry.seq > message.seq);
      session.journal.splice(index < 0 ? session.journal.length : index, 0, { seq: message.seq, cols: message.cols, rows: message.rows });
      break;
    }
    case 'ack': session.acked = Math.max(session.acked, Math.min(message.seq, session.seq)); updateFlow(session); break;
    case 'checkpoint':
      session.base = { cols: message.cols, rows: message.rows, data: message.data };
      session.journal = session.journal.filter(entry => entry.seq > message.seq);
      break;
    case 'remove':
      sessions.delete(message.id);
      if (running) session.process.kill();
      break;
  }
}

const server = createServer(socket => {
  socket.on('error', () => {});
  readMessages<HostRequest>(socket, message => handle(socket, message));
  socket.on('close', () => {
    if (client !== socket) return;
    client = undefined;
    for (const session of sessions.values()) { session.attached = false; updateFlow(session); }
    scheduleIdle();
  });
});
function listen(retry = true) {
  server.once('error', error => {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || !retry || process.platform === 'win32') { console.error(error); process.exit(1); }
    // 能连上说明已有终端服务；连不上则是异常关机留下的文件。
    const probe = connect(socketPath);
    probe.once('connect', () => { probe.destroy(); process.exit(0); });
    probe.once('error', () => { rmSync(socketPath, { force: true }); listen(false); });
  });
  server.listen(socketPath, () => {
    server.removeAllListeners('error'); server.on('error', error => console.error(error));
    if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
    writeFileSync(`${stateFile}.${process.pid}.tmp`, stringify({ pid: process.pid, socket: socketPath, secret } satisfies HostState), { mode: 0o600 });
    renameSync(`${stateFile}.${process.pid}.tmp`, stateFile);
    console.log(`终端服务 ${serviceVersion} 已启动，PID ${process.pid}`);
    scheduleIdle(30_000);
  });
}
// 本进程退出会结束全部终端，单个终端或连接的异常只记录日志。
process.on('uncaughtException', error => console.error('终端服务异常', error));
process.on('unhandledRejection', error => console.error('终端服务异常', error));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish());
process.on('SIGHUP', () => {});
listen();
