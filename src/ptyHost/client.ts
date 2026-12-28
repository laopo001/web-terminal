import { connect, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { hostStateFile, ptyHostProtocol, readMessages, sendMessage, type Checkpoint, type HostMessage, type HostState, type HostedInfo, type JournalEntry, type SpawnOptions } from './protocol.ts';

export interface TerminalEvents {
  replay?: (base: Checkpoint, entries: JournalEntry[], seq: number) => void;
  output: (data: string) => void;
  exit: (exitCode: number) => void;
}
/** 后端持有的终端句柄，PTY 本身在终端服务中。 */
export interface HostedTerminal {
  pid: number;
  name(): Promise<string>;
  write(data: string): void;
  resize(cols: number, rows: number, seq: number): void;
  ack(seq: number): void;
  checkpoint(seq: number, screen: Checkpoint): void;
  /** 结束仍在运行的程序，并让终端服务丢弃该终端。 */
  remove(): void;
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function openSocket(directory: string): Promise<{ socket: Socket; secret: string; pid: number } | undefined> {
  let state: HostState;
  try { state = parse(await readFile(hostStateFile(directory), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (typeof state?.socket !== 'string' || typeof state.secret !== 'string') return undefined;
  return new Promise(resolve => {
    const socket = connect(state.socket);
    socket.once('connect', () => resolve({ socket, secret: state.secret, pid: state.pid }));
    socket.once('error', () => resolve(undefined));
  });
}

export class PtyHost {
  onClose?: () => void;
  readonly closed: Promise<void>;
  private events = new Map<string, TerminalEvents>();
  private requests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private nextRequest = 0;
  private constructor(private socket: Socket, readonly version: string, readonly sessions: HostedInfo[]) {
    this.closed = new Promise(resolve => socket.once('close', () => resolve()));
    socket.on('close', () => {
      for (const request of this.requests.values()) request.reject(new Error('终端服务已断开'));
      this.requests.clear();
      this.onClose?.();
    });
  }

  /** 连接已在运行的终端服务；没有运行时返回 undefined。 */
  static async connect(directory: string): Promise<PtyHost | undefined> {
    const deadline = Date.now() + 8000;
    for (;;) {
      const opened = await openSocket(directory);
      if (!opened) return undefined;
      const { socket, secret } = opened;
      let host: PtyHost | undefined;
      const first = await new Promise<HostMessage | undefined>(resolve => {
        const timer = setTimeout(() => socket.destroy(), 5000);
        socket.on('error', () => {});
        socket.once('close', () => { clearTimeout(timer); resolve(undefined); });
        readMessages<HostMessage>(socket, message => {
          if (host) { host.receive(message); return; }
          clearTimeout(timer);
          if (message.type === 'welcome') host = new PtyHost(socket, message.version, message.sessions);
          resolve(message);
        });
        sendMessage(socket, { type: 'hello', secret });
      });
      if (host && first?.type === 'welcome') {
        if (first.protocol === ptyHostProtocol) return host;
        await host.close();
        throw new Error('正在运行的终端服务与当前版本不兼容。请运行 web-terminal stop --all（会结束全部会话）后重新启动。');
      }
      if (first?.type !== 'busy') return undefined;
      // 旧后端可能仍在退出。
      if (Date.now() > deadline) throw new Error(`另一个后端正在使用 ${directory} 中的终端会话，请先停止它`);
      await delay(100);
    }
  }

  /** 启动独立进程；后端退出、重启或崩溃都不影响它。 */
  static async start(directory: string): Promise<PtyHost> {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const source = import.meta.url.endsWith('.ts');
    const entry = fileURLToPath(new URL(source ? './main.ts' : './pty-host.js', import.meta.url));
    const logFile = join(directory, 'pty-host.log');
    const log = openSync(logFile, 'a', 0o600);
    let failure: Error | undefined;
    try {
      const child = spawn(process.execPath, [...process.execArgv.filter(arg => !arg.startsWith('--inspect')), entry, directory], {
        detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, WEB_TERMINAL_TOKEN: undefined },
      });
      child.once('error', error => { failure = error; });
      child.once('exit', code => { if (code) failure = new Error(`退出码 ${code}`); });
      child.unref();
    } finally { closeSync(log); }
    const deadline = Date.now() + 15000;
    while (!failure && Date.now() < deadline) {
      const host = await PtyHost.connect(directory);
      if (host) return host;
      await delay(30);
    }
    throw new Error(`终端服务启动失败：${failure?.message || '等待超时'}，日志：${logFile}`);
  }

  private receive(message: HostMessage) {
    if (message.type === 'reply') {
      const request = this.requests.get(message.req); this.requests.delete(message.req);
      if (message.error !== undefined) request?.reject(new Error(message.error)); else request?.resolve(message.value);
    } else if (message.type === 'replay') this.events.get(message.id)?.replay?.(message.base, message.entries, message.seq);
    else if (message.type === 'output') this.events.get(message.id)?.output(message.data);
    else if (message.type === 'exit') this.events.get(message.id)?.exit(message.exitCode);
  }
  private request<T>(send: (req: number) => void): Promise<T> {
    if (!this.socket.writable) return Promise.reject(new Error('终端服务已断开'));
    const req = ++this.nextRequest;
    return new Promise<T>((resolve, reject) => { this.requests.set(req, { resolve: resolve as (value: unknown) => void, reject }); send(req); });
  }
  private terminal(id: string, pid: number): HostedTerminal {
    const { socket } = this;
    return {
      pid,
      name: () => this.request<string>(req => sendMessage(socket, { type: 'name', req, id })),
      write: data => sendMessage(socket, { type: 'write', id, data }),
      resize: (cols, rows, seq) => sendMessage(socket, { type: 'resize', id, cols, rows, seq }),
      ack: seq => sendMessage(socket, { type: 'ack', id, seq }),
      checkpoint: (seq, screen) => sendMessage(socket, { type: 'checkpoint', id, seq, ...screen }),
      remove: () => { this.events.delete(id); sendMessage(socket, { type: 'remove', id }); },
    };
  }
  async spawn(id: string, options: SpawnOptions, events: TerminalEvents): Promise<HostedTerminal> {
    this.events.set(id, events);
    try { return this.terminal(id, await this.request<number>(req => sendMessage(this.socket, { type: 'spawn', req, id, ...options }))); }
    catch (error) { this.events.delete(id); throw error; }
  }
  /** 接回后端重启前的终端；先收到 replay，再收到停机期间的输出。 */
  attach({ id, pid }: HostedInfo, events: TerminalEvents): HostedTerminal {
    this.events.set(id, events);
    sendMessage(this.socket, { type: 'attach', id });
    return this.terminal(id, pid);
  }
  /** 只断开连接，终端继续运行。 */
  async close() {
    this.onClose = undefined;
    if (this.socket.destroyed) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => this.socket.destroy(), 1000);
      this.socket.once('close', () => { clearTimeout(timer); resolve(); });
      this.socket.end();
    });
  }
}

/** 结束终端服务和其中全部会话；没有运行时直接返回。 */
export async function stopPtyHost(directory: string): Promise<void> {
  const opened = await openSocket(directory);
  if (!opened) return;
  const { socket, secret, pid } = opened;
  socket.on('error', () => {}); socket.resume();
  const closed = new Promise<boolean>(resolve => { socket.once('close', () => resolve(true)); setTimeout(() => resolve(false), 5000).unref(); });
  sendMessage(socket, { type: 'shutdown', secret });
  if (!await closed) { socket.destroy(); throw new Error(`终端服务没有响应，请检查进程 ${pid}`); }
}
