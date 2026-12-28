import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import type { WebSocket } from 'ws';
import type { Config } from './config.ts';
import type { SessionInfo, ServerMessage } from '../shared/protocol.ts';
import { pasteText } from '../shared/terminalInput.ts';
import { parseTabLayout, reconcileTabLayout, replaceSessionTab, updateTabLayout, type TabLayout, type TabLayoutAction } from '../shared/tabLayout.ts';
import { foregroundInfo } from './processInfo.ts';
import { TerminalScreen } from './terminalScreen.ts';
import { Files, HttpError } from './files.ts';
import { PtyHost, stopPtyHost, type HostedTerminal, type TerminalEvents } from '../ptyHost/client.ts';
import { serviceVersion } from '../shared/service.ts';

/** lagging：网络跟不上输出，暂停增量，等缓冲排空后用快照追上当前画面。 */
interface Client { cols: number; rows: number; lagging: boolean }
interface Session {
  info: SessionInfo; process?: HostedTerminal; clients: Map<WebSocket, Client>; controller?: WebSocket; screen: TerminalScreen;
  /** 画面已处理的输出位置，以及上次检查点的位置。 */
  seq: number; checkpointSeq: number; pendingOutput: string[]; disposed: boolean;
  inputQueue: Promise<void>;
  activityTimer?: ReturnType<typeof setTimeout>;
  cwdTimer?: ReturnType<typeof setTimeout>;
}
const lagLimit = 1024 * 1024;
const publishInterval = 100;
/** 终端服务最多重放约 1 MB 输出，更早的内容由检查点代替。 */
const checkpointInterval = 1024 * 1024;
function deliver(ws: WebSocket, payload: string) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.close(1013, '终端输出过快，请重新连接'); return; }
  ws.send(payload);
}
export function send(ws: WebSocket, message: ServerMessage) { deliver(ws, JSON.stringify(message)); }
export class Sessions {
  private entries = new Map<string, Session>();
  private tabLayout: TabLayout | null = null;
  private shuttingDown = false;
  private watchers = new Set<WebSocket>();
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refreshing = false;
  private publishTimer?: ReturnType<typeof setTimeout>;
  private publishedAt = 0;
  private published = '';
  private host?: PtyHost;
  private hostStarting?: Promise<PtyHost>;
  /** 接回终端服务中仍在运行的会话后再对外提供服务。 */
  static async open(config: Config, files: Files, hostDirectory = config.dataDir) {
    const sessions = new Sessions(config, files, hostDirectory);
    const host = await PtyHost.connect(hostDirectory);
    if (!host) return sessions;
    // 没有会话时换用当前版本；有会话时继续使用正在运行的版本。
    if (!host.sessions.length && host.version !== serviceVersion) { await host.close(); await stopPtyHost(hostDirectory); return sessions; }
    await sessions.resume(host);
    return sessions;
  }
  private constructor(private config: Config, private files: Files, private hostDirectory: string) {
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
    const session: Session = { info, clients: new Map(), seq: 0, checkpointSeq: 0, pendingOutput: [], disposed: false, inputQueue: Promise.resolve(), screen: new TerminalScreen(
      title => { if (info.title !== title) { info.title = title; this.publishSoon(); } }, data => session.process?.write(data),
      progress => {
        if (info.progress?.state === progress?.state && info.progress?.value === progress?.value) return;
        info.progress = progress; this.publishSoon();
      }) };
    return session;
  }
  private useHost(host: PtyHost) {
    this.host = host;
    host.onClose = () => {
      this.host = undefined;
      if (this.shuttingDown) return;
      console.error('终端服务意外退出，会话已结束');
      for (const session of this.entries.values()) if (session.info.running) this.ended(session, -1);
    };
    return host;
  }
  private async ensureHost() {
    if (this.host) return this.host;
    this.hostStarting ??= PtyHost.start(this.hostDirectory).then(host => this.useHost(host)).finally(() => { this.hostStarting = undefined; });
    return this.hostStarting;
  }
  private async resume(host: PtyHost) {
    this.useHost(host);
    await Promise.race([host.closed, Promise.all(host.sessions.map(async hosted => {
      let session = this.entries.get(hosted.id);
      if (!session) {
        // 记录未及保存时用创建信息补回，不丢下仍在运行的程序。
        const { name, cwd, createdAt } = hosted.meta as SessionInfo;
        session = this.makeSession({ id: hosted.id, name, cwd, createdAt, running: true, outputActive: false });
        this.entries.set(hosted.id, session);
      }
      const current = session;
      current.info.running = true;
      await new Promise<void>((resolve, reject) => {
        const events = this.terminalEvents(current);
        current.process = host.attach(hosted, {
          ...events,
          replay: (base, entries, seq) => {
            current.seq = current.checkpointSeq = seq;
            void current.screen.restore(base, entries).then(() => { if (!hosted.exited) resolve(); }, reject);
          },
          exit: exitCode => { void events.exit(exitCode).then(resolve, reject); },
        });
      });
    }))]);
    this.tabLayout = this.tabLayout && reconcileTabLayout(this.tabLayout, [...this.entries.keys()]);
    this.save();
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
        const foreground = await foregroundInfo(session.process!.pid, await session.process!.name());
        if (foreground.cwd) session.info.cwd = foreground.cwd;
        session.info.processName = foreground.processName;
      } catch { /* 会话结束和目录删除时使用最后已知目录 */ }
    }
    return { ...session.info };
  }
  async list() { return Promise.all([...this.entries.keys()].map(id => this.current(id))); }
  private state() {
    return JSON.stringify({ type: 'sessions', sessions: [...this.entries.values()].map(session => session.info), tabLayout: this.tabLayout } satisfies ServerMessage);
  }
  private publish() {
    clearTimeout(this.publishTimer); this.publishTimer = undefined;
    if (!this.watchers.size) return;
    this.publishedAt = Date.now();
    this.published = this.state();
    for (const watcher of this.watchers) deliver(watcher, this.published);
  }
  /** 标题动画和进度可能每秒变化数十次，合并后只推送最新状态。 */
  private publishSoon() {
    if (this.publishTimer || this.shuttingDown) return;
    const wait = this.publishedAt + publishInterval - Date.now();
    if (wait <= 0) this.publish();
    else this.publishTimer = setTimeout(() => this.publish(), wait);
  }
  watch(ws: WebSocket) {
    this.watchers.add(ws);
    deliver(ws, this.state());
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
    try { await this.list(); if (!this.shuttingDown && this.state() !== this.published) this.publish(); }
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
    const host = await this.ensureHost();
    const id = randomUUID();
    const info: SessionInfo = { id, name: (name as string)?.trim() || `终端 ${this.entries.size + 1}`, cwd: dir, createdAt: new Date().toISOString(), running: true, outputActive: false };
    const session = this.makeSession(info);
    try {
      session.process = await this.spawnTerminal(host, session, dir);
      if (info.running) session.process.ack(session.seq);
      else { session.process.remove(); session.process = undefined; }
      // 等待期间列表可能已变化，再次检查。
      if (replaced && this.entries.get(replaced.info.id) !== replaced) throw new HttpError(409, '该会话已被重新打开或关闭');
      if (!replaced && this.entries.size >= 32) throw new HttpError(409, '最多保留 32 个会话，请结束不需要的会话');
    } catch (error) { this.discard(session); throw error; }
    const records = [...this.entries.values()].map(entry => entry === replaced ? info : entry.info);
    if (!replaced) records.push(info);
    const layout = this.tabLayout === null ? null : reconcileTabLayout(
      replaced ? replaceSessionTab(this.tabLayout, replaced.info.id, id) : this.tabLayout, records.map(record => record.id),
    );
    try {
      this.save(layout, records);
    } catch (error) { this.discard(session); throw error; }
    if (replaced) {
      this.entries = new Map([...this.entries].map(([key, entry]) => entry === replaced ? [id, session] : [key, entry]));
      void this.disposeSession(replaced).catch(error => console.error('清理已替换会话失败', error));
    } else this.entries.set(id, session);
    this.tabLayout = layout;
    this.publish();
    return info;
  }
  private discard(session: Session) {
    session.disposed = true;
    session.process?.remove(); void session.screen.dispose();
  }
  private spawnTerminal(host: PtyHost, session: Session, cwd: string) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !['WEB_TERMINAL_TOKEN', 'TMUX', 'TMUX_PANE'].includes(key)) env[key] = value;
    env.TERM = 'xterm-256color'; env.COLORTERM = 'truecolor';
    const { shell } = this.config;
    const args = /(?:^|[/\\])(?:powershell|pwsh)(?:\.exe)?$/i.test(shell) ? ['-NoLogo'] : /(?:^|[/\\])cmd(?:\.exe)?$/i.test(shell) ? ['/Q'] : ['-l'];
    const { cols, rows } = session.screen.terminal;
    return host.spawn(session.info.id, { file: shell, args, cwd, cols, rows, env, meta: session.info }, this.terminalEvents(session));
  }
  private dimensions(cols: number, rows: number) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) throw new HttpError(400, '终端尺寸无效');
    return { cols: Math.min(500, cols), rows: Math.min(300, rows) };
  }
  private terminalEvents(session: Session) {
    return {
      output: (data: string) => {
        // 停止时未处理的输出由终端服务保留，重启后重新发送。
        if (this.shuttingDown || session.disposed) return;
        if (data) this.outputActivity(session);
        // 已有写入在排队时只追加数据；空闲时立即写入，不给单次按键增加延迟。
        if (session.pendingOutput.push(data) > 1) return;
        void session.screen.write(() => session.pendingOutput.splice(0).join(''), output => {
          this.broadcast(session, output);
          session.seq += output.length;
          session.process?.ack(session.seq);
          if (session.seq - session.checkpointSeq > checkpointInterval) this.checkpoint(session);
        }).catch(error => console.error('终端画面更新失败', error));
      },
      exit: (exitCode: number) => this.ended(session, exitCode),
    } satisfies TerminalEvents;
  }
  private checkpoint(session: Session) {
    try { session.process?.checkpoint(session.seq, session.screen.checkpoint()); session.checkpointSeq = session.seq; }
    catch { /* 控制序列尚未结束，下次输出后再试 */ }
  }
  private async ended(session: Session, exitCode: number) {
    if (this.shuttingDown || session.disposed) return;
    await session.screen.run(() => {
      session.process?.remove(); session.process = undefined;
      session.info.running = false; session.info.progress = undefined; this.stopActivity(session); clearTimeout(session.cwdTimer); session.cwdTimer = undefined; this.save(); this.publish();
      for (const [ws, client] of session.clients) {
        if (client.lagging) this.snapshot(session, ws);
        send(ws, { type: 'exit', exitCode }); ws.close(4404, '会话已结束');
      }
      session.clients.clear(); session.controller = undefined;
    });
  }
  private broadcast(session: Session, data: string) {
    if (!session.clients.size) return;
    const payload = JSON.stringify({ type: 'output', data } satisfies ServerMessage);
    for (const [ws, client] of session.clients) {
      if (client.lagging) continue;
      if (ws.bufferedAmount > lagLimit) { client.lagging = true; this.catchUp(session, ws, client); }
      else deliver(ws, payload);
    }
  }
  private catchUp(session: Session, ws: WebSocket, client: Client) {
    setTimeout(() => {
      if (ws.readyState !== 1 || session.clients.get(ws) !== client) return;
      if (ws.bufferedAmount > 64 * 1024) { this.catchUp(session, ws, client); return; }
      void session.screen.run(() => {
        if (session.clients.get(ws) !== client) return;
        client.lagging = false;
        this.snapshot(session, ws);
      });
    }, 100).unref();
  }
  private snapshot(session: Session, ws: WebSocket) {
    try { send(ws, { type: 'snapshot', ...session.screen.snapshot(), controller: ws === session.controller }); }
    catch { send(ws, { type: 'error', message: '画面尚未就绪，正在重新连接' }); ws.close(1013, '画面尚未就绪'); }
  }
  private applySize(session: Session, cols: number, rows: number) {
    const term = session.screen.terminal;
    if (term.cols === cols && term.rows === rows) return;
    session.screen.resize(cols, rows);
    session.process?.resize(cols, rows, session.seq);
    for (const [ws, client] of session.clients) if (!client.lagging) this.snapshot(session, ws);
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
      session.clients.set(ws, { ...size, lagging: false });
      this.snapshot(session, ws);
      send(ws, { type: 'ready', session: session.info });
    });
  }
  /** 输入单独排队：提交前的等待只推迟后续输入，不阻塞画面更新。 */
  private queueInput(session: Session, operation: () => Promise<void>) {
    session.inputQueue = session.inputQueue.then(operation).catch(error => console.error('终端输入失败', error));
  }
  input(id: string, ws: WebSocket, data: string) {
    const session = this.get(id);
    this.queueInput(session, () => session.screen.run(() => {
      if (!session.clients.has(ws)) return;
      session.process?.write(data);
      if (/[\r\n]/.test(data)) this.scheduleCwdRefresh(session);
    }));
  }
  paste(id: string, ws: WebSocket, text: string, submit: boolean) {
    const session = this.get(id);
    this.queueInput(session, async () => {
      if (!session.clients.has(ws) || !session.process) return;
      const process = session.process;
      await session.screen.run(() => process.write(pasteText(text, session.screen.terminal.modes.bracketedPasteMode)));
      if (!submit) return;
      await new Promise(resolve => setTimeout(resolve, 100));
      if (session.process === process && session.info.running) {
        process.write('\r');
        this.scheduleCwdRefresh(session);
      }
    });
  }
  resize(id: string, ws: WebSocket, cols: number, rows: number, claim = false) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return;
    const session = this.get(id), size = this.dimensions(cols, rows);
    void session.screen.run(() => {
      const client = session.clients.get(ws);
      if (!client) return;
      Object.assign(client, size);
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
    session.disposed = true;
    this.stopActivity(session);
    clearTimeout(session.cwdTimer); session.cwdTimer = undefined;
    session.process?.remove();
    for (const ws of session.clients.keys()) ws.close(1000, '会话已结束');
    await session.screen.dispose();
    await this.files.removeUploads(session.info.id);
  }
  /** 只断开终端服务，会话继续运行，下次启动时接回。 */
  async shutdown() {
    this.shuttingDown = true; this.save();
    clearInterval(this.refreshTimer); this.refreshTimer = undefined;
    clearTimeout(this.publishTimer); this.publishTimer = undefined;
    for (const ws of this.watchers) ws.close(1012, '服务重启中');
    this.watchers.clear();
    for (const session of this.entries.values()) {
      this.stopActivity(session);
      clearTimeout(session.cwdTimer); session.cwdTimer = undefined;
      for (const ws of session.clients.keys()) ws.close(1012, '服务重启中');
    }
    await Promise.all([...this.entries.values()].map(session => session.screen.dispose()));
    await this.host?.close();
  }
}
