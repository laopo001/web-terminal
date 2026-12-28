import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDraft, moveDraft, pruneDrafts, saveDraft } from '../src/client/drafts.ts';
import { splitInput } from '../src/shared/terminalInput.ts';

test('重新打开终端时草稿和附件转到新会话，会话消失后清理', () => {
  const draft = { text: '未发送', attachments: [{ file: new File(['x'], 'a.txt'), text: 'x' }] };
  saveDraft('old', draft);
  pruneDrafts(new Set(['new']), 'old'); // 推送早于创建响应到达
  moveDraft('old', 'new');
  assert.deepEqual(loadDraft('new'), draft);
  assert.deepEqual(loadDraft('old'), { text: '', attachments: [] });
  pruneDrafts(new Set());
  assert.equal(loadDraft('new').text, '');
});

test('长输入分段后内容不变，不拆开代理对', () => {
  const text = 'a😀中'.repeat(1000);
  for (const size of [2, 3, 5, 1000]) {
    const parts = splitInput(text, size);
    assert.equal(parts.join(''), text);
    assert(parts.every(part => part.length <= size && !/[\ud800-\udbff]$/.test(part)));
  }
  assert.deepEqual(splitInput(''), []);
});
