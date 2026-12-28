import type { ILinkHandler, ILinkProvider, Terminal } from '@xterm/xterm';

export type LinkHit = { open: () => void };
const nearbyCells = [[-1, 0], [1, 0], [0, -1], [0, 1], [-2, 0], [2, 0], [-1, -1], [1, -1], [-1, 1], [1, 1], [-2, -1], [2, -1], [-2, 1], [2, 1]] as const;

/** 点击链接由前端处理，不再交给接管鼠标的 CLI；Alt（Mac 为 ⌘）点击或从链接开始拖动仍交给 CLI。 */
export function createLinkClicks() {
  let hovered: LinkHit | undefined, probing = false;
  // bypass：接下来的 mousedown 已决定交给 CLI；forwarded：本次点击归 CLI，xterm 不再激活链接。
  let bypass = false, forwarded = false;
  const track = (activate: () => void, hover: (() => void) | undefined) => { hovered = { open: activate }; if (!probing) hover?.(); };
  const forward = (fire: () => void) => { bypass = true; try { fire(); } finally { bypass = false; } };

  return {
    forward,
    wrapProvider: (provider: ILinkProvider): ILinkProvider => ({
      provideLinks: (row, callback) => provider.provideLinks(row, links => callback(links?.map(link => ({
        ...link,
        activate: (event, text) => { if (!forwarded) link.activate(event, text); },
        hover: (event, text) => track(() => link.activate(event, text), () => link.hover?.(event, text)),
        leave: (event, text) => { hovered = undefined; link.leave?.(event, text); },
      })))),
    }),
    wrapHandler: (handler: ILinkHandler): ILinkHandler => ({
      ...handler,
      activate: (event, text, range) => { if (!forwarded) handler.activate(event, text, range); },
      hover: (event, text, range) => track(() => handler.activate(event, text, range), () => handler.hover?.(event, text, range)),
      leave: (event, text, range) => { hovered = undefined; handler.leave?.(event, text, range); },
    }),
    attach(term: Terminal) {
      const element = term.element!, document = element.ownerDocument;
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      const screen = () => element.querySelector<HTMLElement>('.xterm-screen')!;
      // 事件不冒泡，只有 xterm 的链接识别能收到，不会变成发给 CLI 的鼠标报告。
      const send = (type: string, x: number, y: number) => screen().dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y }));
      const linkAt = (x: number, y: number): LinkHit | undefined => {
        const rect = screen().getBoundingClientRect(), height = rect.height / term.rows;
        hovered = undefined; probing = true;
        try {
          // 先移到相邻行再移回来，让 xterm 按当前画面重新识别，不用旧缓存。
          send('mousemove', x, y - rect.top < height ? y + height : y - height);
          send('mousemove', x, y);
        } finally { probing = false; }
        return hovered;
      };
      let pending: { hit: LinkHit; target: EventTarget; x: number; y: number } | undefined, stripAlt = false;
      const hideAlt = (event: MouseEvent) => Object.defineProperty(event, 'altKey', { value: false });
      const down = (event: MouseEvent) => {
        pending = undefined; stripAlt = false; forwarded = bypass;
        if (bypass || event.button !== 0 || term.modes.mouseTrackingMode === 'none' || (event.target as Element).closest('.scrollbar')) return;
        const hit = linkAt(event.clientX, event.clientY);
        // 本地选择不经过 CLI，由 xterm 按普通终端处理。
        if (!hit || (mac ? event.altKey || event.ctrlKey : event.shiftKey)) return;
        if (mac ? event.metaKey : event.altKey) { forwarded = stripAlt = true; hideAlt(event); return; }
        event.preventDefault(); event.stopImmediatePropagation();
        term.focus();
        pending = { hit, target: event.target!, x: event.clientX, y: event.clientY };
      };
      const move = (event: MouseEvent) => {
        if (stripAlt) hideAlt(event);
        if (!pending || !event.bubbles) return;
        if (!event.buttons) { pending = undefined; return; }
        if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < 5) return;
        const { target, x, y } = pending; pending = undefined;
        forward(() => target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1, button: 0, buttons: 1, clientX: x, clientY: y })));
      };
      const up = (event: MouseEvent) => {
        if (stripAlt) { hideAlt(event); stripAlt = false; }
        if (!pending || event.button !== 0) return;
        const { hit } = pending; pending = undefined;
        event.preventDefault(); event.stopImmediatePropagation();
        hit.open();
      };
      element.addEventListener('mousedown', down, true);
      document.addEventListener('mousemove', move, true); document.addEventListener('mouseup', up, true);
      return {
        /** 触屏没有悬停，点按时查询一次并清除悬停样式；nearby 时手指偏一行或两格也算点中，由近到远取第一个。 */
        tapAt(x: number, y: number, nearby = false): LinkHit | undefined {
          const rect = screen().getBoundingClientRect(), width = rect.width / term.cols, height = rect.height / term.rows;
          let hit = linkAt(x, y);
          if (!hit && nearby) for (const [col, row] of nearbyCells) {
            const px = x + col * width, py = y + row * height;
            if (px < rect.left || px >= rect.right || py < rect.top || py >= rect.bottom) continue;
            if (hit = linkAt(px, py)) break;
          }
          send('mouseleave', x, y);
          return hit;
        },
        dispose() {
          element.removeEventListener('mousedown', down, true);
          document.removeEventListener('mousemove', move, true); document.removeEventListener('mouseup', up, true);
        },
      };
    },
  };
}
