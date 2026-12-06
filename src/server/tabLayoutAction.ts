import { HttpError } from './files.ts';
import { isColor, type TabDrop, type TabItem, type TabLayoutAction } from '../shared/tabLayout.ts';

function invalid(): never { throw new HttpError(400, '标签布局操作无效'); }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : invalid();
}

function item(value: unknown): TabItem {
  const { kind, id: itemId } = record(value);
  if (kind !== 'session' && kind !== 'group') return invalid();
  return { kind, id: id(itemId) };
}

function drop(value: unknown): TabDrop {
  const { kind, id: targetId, side } = record(value);
  if (kind === 'end') return { kind };
  if (kind === 'group') return { kind, id: id(targetId) };
  if (kind === 'session' && (side === 'before' || side === 'after')) return { kind, id: id(targetId), side };
  return invalid();
}

export function parseTabLayoutAction(value: unknown): TabLayoutAction {
  const action = record(value);
  switch (action.type) {
    case 'create':
    case 'edit': {
      const { type, name, color } = action;
      if (typeof name !== 'string' || !name.trim() || !isColor(color)) return invalid();
      const group = { id: id(action.id), name: name.trim().slice(0, 40), color };
      return type === 'create' ? { type, ...group, sessionId: id(action.sessionId) } : { type, ...group };
    }
    case 'assign':
      return { type: action.type, sessionId: id(action.sessionId), groupId: action.groupId === null ? null : id(action.groupId) };
    case 'ungroup':
    case 'toggle':
      return { type: action.type, id: id(action.id) };
    case 'color':
      if (action.color !== null && !isColor(action.color)) return invalid();
      return { type: action.type, sessionId: id(action.sessionId), color: action.color };
    case 'move':
      if (action.direction !== 'first' && action.direction !== -1 && action.direction !== 1) return invalid();
      return { type: action.type, item: item(action.item), direction: action.direction };
    case 'drop':
      return { type: action.type, item: item(action.item), target: drop(action.target) };
    default:
      return invalid();
  }
}
