export interface SavedDraft { text: string; attachments: { file: File; text?: string }[] }

const drafts = new Map<string, SavedDraft>();

export function loadDraft(sessionId: string): SavedDraft { return drafts.get(sessionId) ?? { text: '', attachments: [] }; }

export function saveDraft(sessionId: string, draft: SavedDraft) {
  if (draft.text || draft.attachments.length) drafts.set(sessionId, draft);
  else drafts.delete(sessionId);
}

/** 重新打开终端会换新会话，草稿和附件跟随到新会话。 */
export function moveDraft(from: string, to: string) {
  const draft = drafts.get(from);
  if (draft) drafts.set(to, draft);
  drafts.delete(from);
}

export function pruneDrafts(ids: ReadonlySet<string>, keep?: string | null) {
  for (const id of drafts.keys()) if (!ids.has(id) && id !== keep) drafts.delete(id);
}
