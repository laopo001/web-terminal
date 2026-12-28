import { useEffect, useState } from 'react';
import { requestReconnect } from './reconnect';

/** retryAt 为 null 表示正在连接。 */
export function ConnectionBanner({ retryAt }: { retryAt: number | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (retryAt === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  return <div className="connection-banner">
    <span role="status">连接已断开</span>
    <span aria-hidden="true">{retryAt === null ? '正在重连…' : `${Math.max(1, Math.ceil((retryAt - now) / 1000))} 秒后重连`}</span>
    <button disabled={retryAt === null} onClick={requestReconnect}>立即重连</button>
  </div>;
}
