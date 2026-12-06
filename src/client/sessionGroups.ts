import { parseTabLayout, type SessionGroupColor } from '../shared/tabLayout';

export * from '../shared/tabLayout';

const legacyStorageKey = 'web-terminal.tabLayout';

export function loadLegacyTabLayout() {
  try {
    const saved = localStorage.getItem(legacyStorageKey);
    return saved ? parseTabLayout(JSON.parse(saved)) : null;
  } catch { return null; }
}

export function clearLegacyTabLayout() {
  try { localStorage.removeItem(legacyStorageKey); }
  catch { /* 后端已有布局时不会重复导入。 */ }
}

export const groupColorStyles: Record<SessionGroupColor, { label: string; color: string }> = {
  blue: { label: '蓝色', color: '#89b4fa' }, cyan: { label: '青色', color: '#79d3df' },
  green: { label: '绿色', color: '#8ed8a2' }, yellow: { label: '黄色', color: '#efcf79' },
  orange: { label: '橙色', color: '#efa76c' }, red: { label: '红色', color: '#eb8b8b' },
  purple: { label: '紫色', color: '#bb9bea' }, pink: { label: '粉色', color: '#e9a0cb' },
  gray: { label: '灰色', color: '#a8b2bf' },
};
