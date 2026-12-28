import { useEffect, useRef } from 'react';

/** 触屏容易误点且看不到完整地址，打开前先显示；链接用原生 a 打开，不会被当作弹窗拦截。 */
export function LinkDialog({ url, onClose, onCopy, onForward }: {
  url: string; onClose: () => void; onCopy: () => void; onForward?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); cancel.current!.focus(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="session-close-dialog link-dialog" aria-labelledby="link-dialog-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === ref.current) { const rect = ref.current!.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose(); } }}>
    <h2 id="link-dialog-title">打开链接？</h2>
    <p className="link-dialog-url">{url}</p>
    <div className="session-close-actions">
      {onForward && <button className="link-dialog-forward" title="把这次点击发给终端里的程序" onClick={onForward}>交给程序</button>}
      <button ref={cancel} onClick={onClose}>取消</button>
      <button onClick={onCopy}>复制</button>
      <a className="primary" href={url} target="_blank" rel="noopener noreferrer" onClick={onClose}>打开</a>
    </div>
  </dialog>;
}
