const requestEvent = 'web-terminal:reconnect';

export function requestReconnect() { window.dispatchEvent(new Event(requestEvent)); }

/** 网络恢复、切回页面或手动请求时立即重连，不等退避计时结束。 */
export function onReconnectRequest(reconnect: () => void): () => void {
  const visible = () => { if (!document.hidden) reconnect(); };
  window.addEventListener('online', reconnect);
  window.addEventListener(requestEvent, reconnect);
  document.addEventListener('visibilitychange', visible);
  return () => {
    window.removeEventListener('online', reconnect);
    window.removeEventListener(requestEvent, reconnect);
    document.removeEventListener('visibilitychange', visible);
  };
}
