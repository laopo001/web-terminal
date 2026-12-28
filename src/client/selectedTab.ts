const key = 'web-terminal.selectedTab';

/** 当前标签关闭后选择右侧标签，没有则选左侧；优先未折叠的标签。 */
export function neighborTab(order: { id: string; collapsed: boolean }[], closed: string, remaining: ReadonlySet<string>): string | null {
  const index = order.findIndex(tab => tab.id === closed);
  if (index < 0) return null;
  const candidates = [...order.slice(index + 1), ...order.slice(0, index).reverse()].filter(tab => remaining.has(tab.id));
  return (candidates.find(tab => !tab.collapsed) ?? candidates[0])?.id ?? null;
}

/** 优先恢复本窗口的选择；窗口重建后 sessionStorage 为空，使用最近一次选中的标签。 */
export function loadSelectedTab(): string | null {
  try { return sessionStorage.getItem(key) ?? localStorage.getItem(key); }
  catch { return null; }
}

export function saveSelectedTab(id: string | null) {
  try {
    if (id) { sessionStorage.setItem(key, id); localStorage.setItem(key, id); return; }
    const previous = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    // 只清除本窗口留下的记录，不影响其他窗口最近的选择。
    if (previous && localStorage.getItem(key) === previous) localStorage.removeItem(key);
  } catch { /* 存储不可用时，窗口仍保留当前选择。 */ }
}
