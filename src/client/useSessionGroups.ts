import { useEffect, useRef } from 'react';
import { api } from './api';
import { clearLegacyTabLayout, loadLegacyTabLayout, type TabLayout, type TabLayoutAction } from './sessionGroups';

export function useSessionGroups(
  token: string | null,
  onLayout: (layout: TabLayout | null) => void,
  onError: (error: unknown, message: string) => void,
) {
  const connection = useRef<{ signal: AbortSignal; pending: Promise<void> } | null>(null);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const { signal } = controller;
    const legacy = loadLegacyTabLayout();
    const pending = legacy ? api<{ layout: TabLayout | null }>(token, '/api/tab-layout', {
      method: 'POST', body: JSON.stringify({ type: 'import', layout: legacy }), signal,
    }).then(({ layout }) => {
      if (signal.aborted) return;
      clearLegacyTabLayout();
      onLayout(layout);
    }).catch(error => {
      if (!signal.aborted) onError(error, '导入旧标签布局失败');
    }) : Promise.resolve();
    connection.current = { signal, pending };
    return () => { controller.abort(); connection.current = null; };
  }, [token, onLayout, onError]);

  const change = (action: TabLayoutAction) => {
    const current = connection.current;
    if (!token || !current) return;
    current.pending = current.pending.then(async () => {
      if (current.signal.aborted) return;
      const { layout } = await api<{ layout: TabLayout | null }>(token, '/api/tab-layout', {
        method: 'POST', body: JSON.stringify(action), signal: current.signal,
      });
      if (!current.signal.aborted) onLayout(layout);
    }).catch(error => {
      if (!current.signal.aborted) onError(error, '保存标签布局失败');
    });
  };

  return { change, flush: () => connection.current?.pending };
}
