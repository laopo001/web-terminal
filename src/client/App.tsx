import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ServerInfo, SessionInfo } from '../shared/protocol';
import { api, errorText, UnauthorizedError } from './api';
import { CloseSessionDialog } from './CloseSessionDialog';
import { SessionEndedDialog } from './SessionEndedDialog';
import { MessageToast } from './MessageToast';
import { DirectoryPicker } from './DirectoryPicker';
import { useWorkspaceFolders } from './useWorkspaceFolders';
import { SessionTabs } from './SessionTabs';
import { SessionPane } from './SessionPane';
import { useVisualViewport } from './useVisualViewport';
import { SettingsDialog } from './SettingsDialog';
import { defaultTerminalFont } from './terminalFont';
import { loadClientSettings, saveClientSettings } from './clientSettings';
import { useInputFocusPolicy } from './inputFocus';
import { loadSelectedTab, neighborTab, saveSelectedTab } from './selectedTab';
import { moveDraft, pruneDrafts } from './drafts';
import { useSessions } from './useSessions';
import { useSessionGroups } from './useSessionGroups';
import { sessionTabBlocks, type TabLayout } from '../shared/tabLayout';

const tokenKey = 'web-terminal.token';
const emptyLayout: TabLayout = { order: [], groups: [] };

export default function App() {
  useVisualViewport();
  useInputFocusPolicy();
  const [settings, setSettings] = useState(loadClientSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const defaultFont = defaultTerminalFont(navigator.platform);
  const fontFamily = settings.fontFamily || defaultFont;
  const [token, setToken] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authValue, setAuthValue] = useState('');
  const [authError, setAuthError] = useState('');
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [selected, setSelected] = useState(loadSelectedTab);
  const [visited, setVisited] = useState<string[]>(() => selected ? [selected] : []);
  const [notice, setNoticeState] = useState({ id: 0, text: '' });
  const setNotice = useCallback((text: string) => setNoticeState(previous => ({ id: previous.id + 1, text })), []);
  const clearNotice = useCallback(() => setNoticeState(previous => ({ ...previous, text: '' })), []);
  const [busy, setBusy] = useState(false);
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const workspaceFolders = useWorkspaceFolders();
  const [creating, setCreating] = useState(false);
  const [pendingClose, setPendingClose] = useState<SessionInfo | null>(null);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<{ id: string; text: string } | null>(null);
  const [dismissedEndedSession, setDismissedEndedSession] = useState<string | null>(null);
  const selectSession = useCallback((id: string) => {
    setDismissedEndedSession(null);
    setCloseError(null);
    setVisited(list => list.includes(id) ? list : [...list, id]);
    setSelected(id);
  }, []);
  const logout = useCallback(() => {
    localStorage.removeItem(tokenKey); setToken(null); setSelected(null); pruneDrafts(new Set());
    setVisited([]); setPendingClose(null); setCloseError(null); setDismissedEndedSession(null);
  }, []);
  const handleApiError = useCallback((error: unknown, message: string) => { if (error instanceof UnauthorizedError) logout(); else setNotice(`${message}：${errorText(error)}`); }, [logout, setNotice]);
  const { sessions, setSessions, loaded: sessionsLoaded, reachable, tabLayout, updateLayout, refreshLayout } = useSessions(token, logout, handleApiError);
  const { change: changeLayout, flush: flushLayout } = useSessionGroups(token, updateLayout, handleApiError);
  const tabOrder = useRef<{ id: string; collapsed: boolean }[]>([]);
  useLayoutEffect(() => {
    if (!sessionsLoaded) return;
    const ids = new Set(sessions.map(session => session.id));
    pruneDrafts(ids, replacingId);
    // 当前标签被关闭（包括在其他设备上）时，按关闭前的显示顺序切到相邻标签。
    const missing = selected && selected !== replacingId && !ids.has(selected);
    const next = missing ? neighborTab(tabOrder.current, selected, ids) : null;
    tabOrder.current = sessionTabBlocks(sessions, tabLayout ?? emptyLayout)
      .flatMap(block => block.sessions.map(session => ({ id: session.id, collapsed: !!block.group?.collapsed })));
    if (next) selectSession(next);
    else if (missing) setSelected(null);
    setVisited(previous => previous.every(id => ids.has(id)) ? previous : previous.filter(id => ids.has(id)));
  }, [sessions, sessionsLoaded, replacingId, selected, tabLayout, selectSession]);
  useEffect(() => { saveSelectedTab(selected); }, [selected]);
  useEffect(() => {
    const saved = localStorage.getItem(tokenKey);
    if (!saved) { setAuthChecking(false); return; }
    fetch('/api/auth', { headers: { Authorization: `Bearer ${saved}` } }).then(response => {
      if (response.ok) { setToken(saved); }
      else if (response.status === 401) localStorage.removeItem(tokenKey);
      else setAuthError(`验证暂时失败：HTTP ${response.status}。令牌已保留，请重试。`);
    }).catch(() => setAuthError('无法连接服务器。令牌已保留，请重试。')).finally(() => setAuthChecking(false));
  }, []);
  const login = async (value: string) => {
    setAuthError(''); setBusy(true);
    try {
      const response = await fetch('/api/auth', { headers: { Authorization: `Bearer ${value}` } });
      if (!response.ok) throw new Error(response.status === 401 ? '令牌无效' : `HTTP ${response.status}`);
      localStorage.setItem(tokenKey, value); setToken(value); setAuthValue('');
    } catch (error) { setAuthError(errorText(error)); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!token) return;
    let active = true;
    api<ServerInfo>(token, '/api/info').then(server => {
      if (!active) return; setInfo(server);
    }).catch(error => { if (active) handleApiError(error, '加载失败'); });
    return () => { active = false; };
  }, [token, handleApiError]);
  const current = sessions.find(s => s.id === selected);
  const endedSession = current && !current.running && dismissedEndedSession !== current.id && !pendingClose && !creating && !settingsOpen ? current : null;

  const createSession = async (cwd: string, replaced?: SessionInfo) => {
    if (!token || busy) return; setBusy(true);
    if (replaced) setReplacingId(replaced.id);
    try {
      if (replaced) await flushLayout();
      const created = await api<SessionInfo>(token, '/api/sessions', {
        method: 'POST', body: JSON.stringify({ cwd, replaceId: replaced?.id }),
      });
      setSessions(list => {
        const remaining = replaced ? list.filter(session => session.id !== replaced.id) : list;
        return remaining.some(session => session.id === created.id) ? remaining : [...remaining, created];
      });
      if (replaced) {
        moveDraft(replaced.id, created.id);
        void refreshLayout();
        setVisited(list => list.includes(created.id) ? list : [...list, created.id]);
        setSelected(id => id === replaced.id ? created.id : id);
      } else {
        selectSession(created.id);
        setCreating(false);
      }
      setNotice(replaced ? '终端已重新打开' : '会话已创建');
    }
    catch (error) { if (error instanceof UnauthorizedError) logout(); throw error; } finally { setBusy(false); setReplacingId(null); }
  };
  const endSession = async (session: SessionInfo) => {
    if (!token || closing) return;
    setClosing(true); setCloseError(null);
    try { await api(token, `/api/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' }); setSessions(list => list.filter(s => s.id !== session.id)); setPendingClose(current => current?.id === session.id ? null : current); setNotice('会话已结束'); }
    catch (error) { setCloseError({ id: session.id, text: errorText(error) }); handleApiError(error, '结束失败'); }
    finally { setClosing(false); }
  };
  if (authChecking) return <main className="auth-shell"><div className="auth-card"><span className="brand-mark">›_</span><h1>连接终端</h1><p>正在验证保存的访问令牌…</p></div></main>;
  if (!token) return <main className="auth-shell"><form className="auth-card" onSubmit={event => { event.preventDefault(); void login(authValue.trim() || localStorage.getItem(tokenKey) || ''); }}><span className="brand-mark">›_</span><h1>Web Terminal</h1><p>输入访问令牌，连接到你的工作空间。</p><label htmlFor="token">访问令牌</label><input id="token" type="password" autoComplete="off" value={authValue} onChange={e => setAuthValue(e.target.value)} placeholder={localStorage.getItem(tokenKey) ? '已保存令牌，可直接重试' : '粘贴访问令牌'} /><button className="primary" disabled={busy}>连接</button>{authError && <div className="error" role="alert">{authError}</div>}</form></main>;
  return <div className="app"><header className="tabs-bar">
    <SessionTabs sessions={sessions} selected={selected} reachable={reachable} onSelect={selectSession} onClose={session => { setCloseError(null); setPendingClose(session); }} layout={tabLayout ?? emptyLayout} onLayoutChange={changeLayout} />
    <div className="tab-actions"><button title="设置" aria-label="设置" onClick={() => setSettingsOpen(true)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3h4l.5 3 2 .9 2.5-1.5 2 3.4-2 2.1v2.2l2 2.1-2 3.4-2.5-1.5-2 .9-.5 3h-4l-.5-3-2-.9-2.5 1.5-2-3.4 2-2.1v-2.2l-2-2.1 2-3.4 2.5 1.5 2-.9Z" /><circle cx="12" cy="12" r="3" /></svg></button><button title="创建会话" aria-label="创建会话" onClick={() => setCreating(value => !value)}>＋</button></div>
    {creating && <DirectoryPicker token={token} initialPath={workspaceFolders[0]?.path || current?.cwd || info?.defaultCwd || ''} home={info?.defaultCwd || ''} folders={workspaceFolders} busy={busy} onCreate={createSession} onClose={() => setCreating(false)} onUnauthorized={logout} />}
  </header><div className="workspace">
    {!current && <div className="content"><div className="terminal-pane"><div className="empty-session"><strong>命令行终端</strong><p>{sessions.length ? '选择已有会话继续使用，或新建一个 Shell。' : '新建一个普通 Shell，运行你需要的命令。'}</p><button className="primary" disabled={busy} onClick={() => setCreating(true)}>新建 Shell</button></div></div></div>}
    {sessions.filter(session => visited.includes(session.id)).map(session => <SessionPane key={session.id} sessionId={session.id} cwd={session.cwd} token={token} active={selected === session.id} blocked={endedSession?.id === session.id} focusable={selected === session.id && !endedSession && !pendingClose && !creating && !settingsOpen} fontFamily={fontFamily} interactionMode={settings.interactionMode} maxUploadBytes={info?.maxUploadBytes ?? 20 * 1024 * 1024} onNotice={setNotice} onUnauthorized={logout} />)}
    {endedSession && <SessionEndedDialog key={endedSession.id} session={endedSession} busy={busy || closing} error={closeError?.id === endedSession.id ? closeError.text : ''} onCancel={() => { setCloseError(null); setDismissedEndedSession(endedSession.id); }} onCloseTab={() => void endSession(endedSession)} onCreate={() => createSession(endedSession.cwd, endedSession)} />}
  </div>
  {notice.text && <MessageToast key={notice.id} message={notice.text} onClose={clearNotice} />}
  {pendingClose && <CloseSessionDialog name={pendingClose.name} busy={closing} error={closeError?.id === pendingClose.id ? closeError.text : ''} onCancel={() => setPendingClose(null)} onConfirm={() => void endSession(pendingClose)} />}
  {settingsOpen && <SettingsDialog value={settings} defaultFont={defaultFont} onClose={() => setSettingsOpen(false)} onSave={next => { saveClientSettings(next); setSettings(next); setSettingsOpen(false); }} />}
  </div>;
}
