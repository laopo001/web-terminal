import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSelectedTab, neighborTab, saveSelectedTab } from '../src/client/selectedTab.ts';

test('关闭当前标签后优先选右侧，其次左侧，跳过折叠分组', () => {
  const order = [{ id: 'a', collapsed: false }, { id: 'b', collapsed: false }, { id: 'c', collapsed: true }, { id: 'd', collapsed: false }];
  const without = (...ids: string[]) => new Set(order.map(tab => tab.id).filter(id => !ids.includes(id)));
  assert.equal(neighborTab(order, 'a', without('a')), 'b');
  assert.equal(neighborTab(order, 'b', without('b')), 'd');
  assert.equal(neighborTab(order, 'd', without('d')), 'b');
  assert.equal(neighborTab(order, 'd', new Set(['c'])), 'c');
  assert.equal(neighborTab(order, 'a', new Set()), null);
  assert.equal(neighborTab(order, 'unknown', without()), null);
});

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}
const use = (name: 'sessionStorage' | 'localStorage', value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, value });

test('刷新恢复本窗口标签，窗口重建后恢复最近选中的标签', () => {
  const first = new MemoryStorage(), second = new MemoryStorage();
  use('localStorage', new MemoryStorage());
  use('sessionStorage', first); saveSelectedTab('a');
  use('sessionStorage', second); saveSelectedTab('b');
  use('sessionStorage', first); assert.equal(loadSelectedTab(), 'a');
  use('sessionStorage', new MemoryStorage()); assert.equal(loadSelectedTab(), 'b');
});

test('关闭标签只清除本窗口的记录，存储不可用时安全回退', () => {
  const first = new MemoryStorage(), second = new MemoryStorage();
  use('localStorage', new MemoryStorage());
  use('sessionStorage', first); saveSelectedTab('a');
  use('sessionStorage', second); saveSelectedTab('b');
  use('sessionStorage', first); saveSelectedTab(null); assert.equal(loadSelectedTab(), 'b');
  use('sessionStorage', second); saveSelectedTab(null); assert.equal(loadSelectedTab(), null);
  use('sessionStorage', undefined);
  assert.equal(loadSelectedTab(), null); assert.doesNotThrow(() => saveSelectedTab('c'));
});
