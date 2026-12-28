import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 终端服务跨后端版本长期运行；只增加可选字段，不兼容的改动才提升此版本。 */
export const ptyHostProtocol = 1;

/** 位置（seq）为该终端累计输出的字符数。 */
export interface Checkpoint { cols: number; rows: number; data: string }
export type JournalEntry = { seq: number; data: string } | { seq: number; cols: number; rows: number };
export interface HostedInfo { id: string; pid: number; meta: unknown; exited: boolean }
export interface SpawnOptions { file: string; args: string[]; cwd: string; cols: number; rows: number; env: Record<string, string>; meta: unknown }

export type HostRequest =
  | { type: 'hello'; secret: string }
  | { type: 'shutdown'; secret: string }
  | ({ type: 'spawn'; req: number; id: string } & SpawnOptions)
  | { type: 'name'; req: number; id: string }
  | { type: 'attach'; id: string }
  | { type: 'write'; id: string; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number; seq: number }
  | { type: 'ack'; id: string; seq: number }
  | ({ type: 'checkpoint'; id: string; seq: number } & Checkpoint)
  | { type: 'remove'; id: string };

export type HostMessage =
  | { type: 'welcome'; protocol: number; version: string; sessions: HostedInfo[] }
  | { type: 'busy' }
  | { type: 'reply'; req: number; value?: unknown; error?: string }
  | { type: 'replay'; id: string; seq: number; base: Checkpoint; entries: JournalEntry[] }
  | { type: 'output'; id: string; data: string }
  | { type: 'exit'; id: string; exitCode: number };

export interface HostState { pid: number; socket: string; secret: string }
export const hostStateFile = (directory: string) => join(directory, 'pty-host.yaml');

/** 每个目录固定一个地址，系统保证同一时间只有一个终端服务能监听。 */
export function hostSocketPath(directory: string): string {
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return `\\\\.\\pipe\\web-terminal-${hash}`;
  const path = join(directory, 'pty-host.sock');
  return Buffer.byteLength(path) < 100 ? path : join(tmpdir(), `web-terminal-${hash}.sock`);
}

export function sendMessage(socket: Socket, message: HostRequest | HostMessage) {
  if (socket.writable) socket.write(JSON.stringify(message) + '\n');
}

/** 每行一条 JSON 消息。 */
export function readMessages<T>(socket: Socket, handle: (message: T) => void) {
  const decoder = new StringDecoder('utf8');
  let parts: string[] = [];
  socket.on('data', chunk => {
    let text = decoder.write(chunk as Buffer);
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
      parts.push(text.slice(0, end)); text = text.slice(end + 1);
      const line = parts.join(''); parts = [];
      try { handle(JSON.parse(line) as T); }
      catch (error) { console.error('终端服务消息处理失败', error); socket.destroy(); return; }
    }
    if (text) parts.push(text);
  });
}
