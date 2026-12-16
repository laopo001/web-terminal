import { useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '../shared/protocol';
import { errorText } from './api';
import { sessionLabel } from './SessionTabs';

export function SessionEndedDialog({ session, busy, error: closeError, onCancel, onCloseTab, onCreate }: {
  session: SessionInfo;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onCloseTab: () => void;
  onCreate: () => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const dialog = ref.current!;
    dialog.show();
    return () => dialog.close();
  }, []);
  const create = async () => {
    setError('');
    try { await onCreate(); } catch (error) { setError(errorText(error)); }
  };
  return <div className="session-ended-overlay"><dialog ref={ref} className="session-close-dialog session-ended-dialog" aria-labelledby="session-ended-title"
    onKeyDown={event => { if (event.key === 'Escape' && !busy) onCancel(); }}>
    <button className="session-ended-cancel" aria-label="取消" title="取消" disabled={busy} onClick={onCancel}>×</button>
    <h2 id="session-ended-title">会话已结束</h2>
    <dl className="session-ended-details">
      <dt>终端标题</dt><dd>{sessionLabel(session).name}</dd>
      <dt>前台进程</dt><dd>{session.processName?.trim() || '未记录'}</dd>
      <dt>工作目录</dt><dd className="session-ended-path">{session.cwd}</dd>
    </dl>
    {error && <p className="error" role="alert">{error}</p>}
    {closeError && <p className="error" role="alert">{closeError}</p>}
    <div className="session-close-actions">
      <button disabled={busy} onClick={onCloseTab}>关闭</button>
      <button className="primary" disabled={busy} onClick={() => void create()}>{busy ? '正在创建…' : '在当前路径重新打开终端'}</button>
    </div>
  </dialog></div>;
}
