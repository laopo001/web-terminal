import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import * as pty from 'node-pty';
import type { WebSocket } from 'ws';
import type { Config } from './config.ts';
import type { SessionInfo, ServerMessage } from '../shared/protocol.ts';
import { pasteText } from '../shared/terminalInput.ts';
import { parseTabLayout, reconcileTabLayout, replaceSessionTab, updateTabLayout, type TabLayout, type TabLayoutAction } from '../shared/tabLayout.ts';
import { foregroundInfo } from './processInfo.ts';
import { TerminalScreen } from './terminalScreen.ts';
import { Files, HttpError } from './files.ts';

interface Session {
  info: SessionInfo; process?: pty.IPty; clients: Map<WebSocket, { cols: number; rows: number }>; controller?: WebSocket; screen: TerminalScreen; pendingBytes: number;
  activityTimer?: ReturnType<typeof setTimeout>;
  cwdTimer?: ReturnType<typeof setTimeout>;
}
export function send(ws: WebSocket, message: ServerMessage) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.close(1013, '终端输出过快，请重新连接'); return; }
  ws.send(JSON.stringify(message));
}
export class Sessions {
  private entries = new Map<string, Session>();
  private tabLayout: TabLayout | null = null;
  private shuttingDown = false;
  private watchers = new Set<WebSocket>();
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refreshing = false;
  constructor(private config: Config, private files: Files) {
    const saved = join(config.dataDir, 'sessions.yaml');
    if (existsSync(saved)) {
      const state = parse(readFileSync(saved, 'utf8'));
      const records = Array.isArray(state) ? state : state?.sessions;
      if (!Array.isArray(records)) throw new Error('sessions.yaml 格式无效');
      for (const record of records as SessionInfo[]) {
        if (!/^[a-f0-9-]{36}$/.test(record.id)) continue;
        const { id, name, cwd, createdAt, processName, title } = record;
        const info: SessionInfo = {
          id, name, cwd, createdAt, running: false, outputActive: false,
          processName: typeof processName === 'string' ? processName : undefined,
          title: typeof title === 'string' ? title : undefined,
        };
        this.entries.set(info.id, this.makeSession(info));
      }
      if (!Array.isArray(state) && state.tabLayout != null) {
        this.tabLayout = reconcileTabLayout(parseTabLayout(state.tabLayout), [...this.entries.keys()]);
      }
    }
  }
  private makeSession(info: SessionInfo): Session {
    const session: Session = { info, clients: new Map(), pendingBytes: 0, screen: new TerminalScreen(
      title => { if (info.title !== title) { info.title = title; this.publish(); } }, data => session.process?.write(data),
      progress => {
        if (info.progress?.state === progress?.state && info.progress?.value === progress?.value) return;
        info.progress = progress; this.publish();
      }) };
    return session;
  }
  private save(layout = this.tabLayout, records = [...this.entries.values()].map(s => s.info)) {
    const file = join(this.config.dataDir, 'sessions.yaml');
    writeFileSync(`${file}.tmp`, stringify(layout === null ? records : { sessions: records, tabLayout: layout }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
  get layout() { return this.tabLayout; }
  importTabLayout(value: unknown) {
    if (this.tabLayout !== null) return this.tabLayout;
    return this.changeTabLayout(parseTabLayout(value));
  }
  applyTabLayout(action: TabLayoutAction) {
    return this.changeTabLayout(updateTabLayout(this.tabLayout ?? { order: [], groups: [] }, [...this.entries.keys()], action));
  }
  private changeTabLayout(candidate: TabLayout) {
    const ids = [...this.entries.keys()];
    const previous = this.tabLayout ?? reconcileTabLayout({ order: [], groups: [] }, ids);
    const next = reconcileTabLayout(candidate, ids);
    if (JSON.stringify(next) !== JSON.stringify(previous)) {
      this.save(next);
      this.tabLayout = next;
      this.publish();
    }
    return this.tabLayout;
  }
  get(id: string) {
    const session = this.entries.get(id);
    if (!session) throw new HttpError(404, '会话不存在');
    return session;
  }
  async current(id: string) {
    const session = this.get(id);
    if (session.info.running) {
      try {
        const foreground = await foregroundInfo(session.process!.pid, session.process!.process);
        if (foreground.cwd) session.info.cwd = foreground.cwd;
        session.info.processName = foreground.processName;
      } catch { /* 会话结束和目录删除时使用最后已知目录 */ }
    }
    return { ...session.info };
  }
  async list() { return Promise.all([...this.entries.keys()].map(id => this.current(id))); }
  private publish(ws?: WebSocket) {
    const message: ServerMessage = { type: 'sessions', sessions: [...this.entries.values()].map(session => ({ ...session.info })), tabLayout: this.tabLayout };
    if (ws) send(ws, message);
    else for (const watcher of this.watchers) send(watcher, message);
  }
  watch(ws: WebSocket) {
    this.watchers.add(ws);
    this.publish(ws);
    ws.once('close', () => {
      this.watchers.delete(ws);
      if (!this.watchers.size) { clearInterval(this.refreshTimer); this.refreshTimer = undefined; }
    });
    if (!this.refreshTimer) this.refreshTimer = setInterval(() => void this.refresh(), 5000);
    void this.refresh();
  }
  private async refresh() {
    if (this.refreshing || this.shuttingDown) return;
    this.refreshing = true;
    try { await this.list(); if (!this.shuttingDown) this.publish(); }
    catch (error) { console.error('会话状态更新失败', error); }
    finally { this.refreshing = false; }
  }
  private async refreshSession(session: Session) {
    if (this.shuttingDown || this.entries.get(session.info.id) !== session || !session.info.running) return;
    const previousCwd = session.info.cwd, previousProcess = session.info.processName;
    try {
      const updated = await this.current(session.info.id);
      if (!this.shuttingDown && this.entries.get(session.info.id) === session && (updated.cwd !== previousCwd || updated.processName !== previousProcess)) {
        this.publish();
      }
    } catch { /* 会话可能刚退出 */ }
  }
  private scheduleCwdRefresh(session: Session, delay = 150) {
    clearTimeout(session.cwdTimer);
    session.cwdTimer = setTimeout(() => {
      session.cwdTimer = undefined;
      void this.refreshSession(session);
    }, delay);
  }
  private stopActivity(session: Session) {
    clearTimeout(session.activityTimer); session.activityTimer = undefined;
    session.info.outputActive = false;
  }
  private outputActivity(session: Session) {
    clearTimeout(session.activityTimer);
    if (!session.info.outputActive) { session.info.outputActive = true; this.publish(); }
    session.activityTimer = setTimeout(() => {
      this.stopActivity(session);
      void this.current(session.info.id).catch(() => undefined).finally(() => {
        if (!this.shuttingDown && this.entries.get(session.info.id) === session) this.publish();
      });
    }, 800);
  }
  async create(name?: unknown, cwd?: unknown, replaceId?: unknown) {
    if (name !== undefined && (typeof name !== 'string' || name.length > 80)) throw new HttpError(400, '会话名称最多 80 字符');
    if (cwd !== undefined && typeof cwd !== 'string') throw new HttpError(400, '工作目录无效');
    if (replaceId !== undefined && typeof replaceId !== 'string') throw new HttpError(400, '替换的会话无效');
    const dir = await this.files.directory((cwd as string) || this.config.defaultCwd);
    const replaced = replaceId === undefined ? undefined : this.get(replaceId);
    if (replaced?.info.running) throw new HttpError(409, '只能重新打开已结束的会话');
    if (!replaced && this.entries.size >= 32) throw new HttpError(409, '最多保留 32 个会话，请结束不需要的会话');
    const id = randomUUID();
    const info: SessionInfo = { id, name: (name as string)?.trim() || `终端 ${this.entries.size + 1}`, cwd: dir, createdAt: new Date().toISOString(), running: true, outputActive: false };
    const session = this.makeSession(info);
    const records = [...this.entries.values()].map(entry => entry === replaced ? info : entry.info);
    if (!replaced) records.push(info);
    const layout = this.tabLayout === null ? null : reconcileTabLayout(
      replaced ? replaceSessionTab(this.tabLayout, replaced.info.id, id) : this.tabLayout, records.map(record => record.id),
    );
    try {
      this.ensureProcess(session);
      this.save(layout, records);
    } catch (error) {
      session.process?.kill(); void session.screen.dispose();
      throw error;
    }
    if (replaced) {
      this.entries = new Map([...this.entries].map(([key, entry]) => entry === replaced ? [id, session] : [key, entry]));
      void this.disposeSession(replaced).catch(error => console.error('清理已替换会话失败', error));
    } else this.entries.set(id, session);
    this.tabLayout = layout;
    this.publish();
    return info;
  }
  private spawnTerminal(command: string, args: string[], cwd: string, cols: number, rows: number) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !['WEB_TERMINAL_TOKEN', 'TMUX', 'TMUX_PANE'].includes(key)) env[key] = value;
    env.TERM = 'xterm-256color'; env.COLORTERM = 'truecolor';
    return pty.spawn(command, args, { name: 'xterm-256color', cols, rows, cwd, env });
  }
  private dimensions(cols: number, rows: number) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) throw new HttpError(400, '终端尺寸无效');
    return { cols: Math.min(500, cols), rows: Math.min(300, rows) };
  }
  private ensureProcess(session: Session) {
    if (session.process || !session.info.running) return;
    const shellArgs = /(?:^|[/\\])(?:powershell|pwsh)(?:\.exe)?$/i.test(this.config.shell) ? ['-NoLogo']
      : /(?:^|[/\\])cmd(?:\.exe)?$/i.test(this.config.shell) ? ['/Q'] : ['-l'];
    const terminalProcess = this.spawnTerminal(this.config.shell, shellArgs, session.info.cwd, 100, 30);
    session.process = terminalProcess;
    terminalProcess.onData(data => {
      if (this.shuttingDown || this.entries.get(session.info.id) !== session) return;
      if (data) this.outputActivity(session);
      session.pendingBytes += data.length;
      if (session.pendingBytes > 256 * 1024) terminalProcess.pause();
      void session.screen.write(data, () => {
        for (const ws of session.clients.keys()) send(ws, { type: 'output', data });
        session.pendingBytes -= data.length;
        if (session.pendingBytes < 64 * 1024) terminalProcess.resume();
      }).catch(error => console.error('终端画面更新失败', error));
    });
    terminalProcess.onExit(({ exitCode }) => {
      session.process = undefined;
      if (this.shuttingDown || this.entries.get(session.info.id) !== session) return;
      void session.screen.run(() => {
        session.info.running = false; session.info.progress = undefined; this.stopActivity(session); clearTimeout(session.cwdTimer); session.cwdTimer = undefined; this.save(); this.publish();
        for (const ws of session.clients.keys()) { send(ws, { type: 'exit', exitCode }); ws.close(4404, '会话已结束'); }
        session.clients.clear(); session.controller = undefined;
      });
    });
  }
  private snapshot(session: Session, ws: WebSocket) {
    try { send(ws, { type: 'snapshot', ...session.screen.snapshot(), controller: ws === session.controller }); }
    catch { send(ws, { type: 'error', message: '画面尚未就绪，正在重新连接' }); ws.close(1013, '画面尚未就绪'); }
  }
  private applySize(session: Session, cols: number, rows: number) {
    const term = session.screen.terminal;
    if (term.cols === cols && term.rows === rows) return;
    session.screen.resize(cols, rows);
    session.process?.resize(cols, rows);
    for (const ws of session.clients.keys()) this.snapshot(session, ws);
  }
  async attach(id: string, ws: WebSocket, cols: number, rows: number) {
    const session = this.get(id), size = this.dimensions(cols, rows);
    if (!session.info.running) throw new HttpError(409, '会话已结束，请新建终端');
    ws.once('close', () => {
      void session.screen.run(() => {
        session.clients.delete(ws);
        if (session.controller !== ws) return;
        session.controller = session.clients.keys().next().value;
        if (session.controller) {
          const next = session.clients.get(session.controller)!;
          send(session.controller, { type: 'control', controller: true });
          this.applySize(session, next.cols, next.rows);
        }
      });
    });
    await this.current(id);
    await session.screen.run(() => {
      if (ws.readyState !== 1) return;
      if (!session.info.running) throw new HttpError(409, '会话已结束');
      if (!session.controller) { session.controller = ws; this.applySize(session, size.cols, size.rows); }
      session.clients.set(ws, size);
      this.snapshot(session, ws);
      send(ws, { type: 'ready', session: session.info });
    });
  }
  input(id: string, ws: WebSocket, data: string) {
    const session = this.get(id);
    void session.screen.run(() => {
      if (!session.clients.has(ws)) return;
      session.process?.write(data);
      if (/[\r\n]/.test(data)) this.scheduleCwdRefresh(session);
    });
  }
  paste(id: string, ws: WebSocket, text: string, submit: boolean) {
    const session = this.get(id);
    void session.screen.run(async () => {
      if (!session.clients.has(ws) || !session.process) return;
      const process = session.process;
      process.write(pasteText(text, session.screen.terminal.modes.bracketedPasteMode));
      if (submit) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (session.process === process && session.info.running) {
          process.write('\r');
          this.scheduleCwdRefresh(session);
        }
      }
    });
  }
  resize(id: string, ws: WebSocket, cols: number, rows: number, claim = false) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return;
    const session = this.get(id), size = this.dimensions(cols, rows);
    void session.screen.run(() => {
      if (!session.clients.has(ws)) return;
      session.clients.set(ws, size);
      if (claim && session.controller !== ws) {
        session.controller = ws;
        for (const client of session.clients.keys()) send(client, { type: 'control', controller: client === ws });
      }
      if (session.controller === ws) this.applySize(session, size.cols, size.rows);
    });
  }
  async remove(id: string) {
    const session = this.get(id);
    const records = [...this.entries.values()].filter(entry => entry !== session).map(entry => entry.info);
    const layout = this.tabLayout === null ? null : reconcileTabLayout(this.tabLayout, records.map(record => record.id));
    this.save(layout, records);
    this.entries.delete(id);
    this.tabLayout = layout;
    this.publish();
    await this.disposeSession(session);
  }
  private async disposeSession(session: Session) {
    this.stopActivity(session);
    clearTimeout(session.cwdTimer); session.cwdTimer = undefined;
    session.process?.kill();
    for (const ws of session.clients.keys()) ws.close(1000, '会话已结束');
    await session.screen.dispose();
    await this.files.removeUploads(session.info.id);
  }
  async shutdown() {
    this.shuttingDown = true; this.save();
    clearInterval(this.refreshTimer); this.refreshTimer = undefined;
    for (const ws of this.watchers) ws.close(1012, '服务重启中');
    this.watchers.clear();
    for (const session of this.entries.values()) {
      this.stopActivity(session);
      clearTimeout(session.cwdTimer); session.cwdTimer = undefined;
      for (const ws of session.clients.keys()) ws.close(1012, '服务重启中');
      session.process?.kill();
    }
    await Promise.all([...this.entries.values()].map(session => session.screen.dispose()));
  }
}
