import test from 'node:test';
import assert from 'node:assert/strict';
import type { ILink, Terminal } from '@xterm/xterm';
import { createLinkClicks } from '../src/client/linkClicks.ts';

class FakeMouseEvent extends Event {
  button = 0; buttons = 0; clientX = 0; clientY = 0; altKey = false; shiftKey = false; metaKey = false; ctrlKey = false;
  constructor(type: string, init: EventInit & Partial<FakeMouseEvent> = {}) {
    super(type, init);
    const { bubbles: _b, cancelable: _c, composed: _d, ...rest } = init; Object.assign(this, rest);
  }
}

/** 第 0 行 x < 100 是链接；element 收到且未被拦下的 mousedown 视为发给 CLI。 */
function setup(mode = 'any') {
  const document = new EventTarget(), screen = new EventTarget(), element = new EventTarget();
  Object.assign(screen, { closest: () => null, getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 200, width: 400, height: 200 }) });
  Object.assign(element, { ownerDocument: document, querySelector: () => screen, closest: () => null });
  const opened: string[] = [], sent: FakeMouseEvent[] = [];
  const clicks = createLinkClicks();
  const link = { text: 'u', range: { start: { x: 1, y: 1 }, end: { x: 9, y: 1 } }, activate: () => opened.push('u') } as unknown as ILink;
  let tracked!: ILink;
  clicks.wrapProvider({ provideLinks: (_row, callback) => callback([link]) }).provideLinks(1, links => { tracked = links![0]!; });
  let over = false;
  screen.addEventListener('mousemove', event => {
    const mouse = event as unknown as MouseEvent, inside = mouse.clientY < 20 && mouse.clientX < 100;
    if (over && !inside) tracked.leave!(mouse, 'u');
    if (!over && inside) tracked.hover!(mouse, 'u');
    over = inside;
  });
  const handle = clicks.attach({ element, rows: 10, cols: 40, modes: { mouseTrackingMode: mode }, focus() {} } as unknown as Terminal);
  element.addEventListener('mousedown', event => sent.push(event as FakeMouseEvent));
  const fire = (target: EventTarget, type: string, init: Partial<FakeMouseEvent>) => { const event = new FakeMouseEvent(type, { bubbles: true, cancelable: true, ...init }); target.dispatchEvent(event); return event; };
  return { clicks, handle, opened, sent, tracked,
    down: (init: Partial<FakeMouseEvent>) => fire(element, 'mousedown', { buttons: 1, ...init }),
    move: (init: Partial<FakeMouseEvent>) => fire(document, 'mousemove', { buttons: 1, ...init }),
    up: (init: Partial<FakeMouseEvent>) => fire(document, 'mouseup', init) };
}

test('CLI 接管鼠标时，点中链接只打开链接，其他点击、拖动与 Alt 点击仍交给 CLI', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'MouseEvent');
  const platform = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'MouseEvent', { configurable: true, value: FakeMouseEvent });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Linux' } });
  try {
    const a = setup(); const at = { clientX: 10, clientY: 10 };
    a.down(at); a.up(at);
    assert.deepEqual(a.opened, ['u']); assert.equal(a.sent.length, 0);

    a.down({ clientX: 150, clientY: 10 }); a.up({ clientX: 150, clientY: 10 });
    assert.equal(a.opened.length, 1); assert.equal(a.sent.length, 1);

    // 从链接开始拖动：补发按下事件，松开时不打开。
    a.down(at); a.move({ clientX: 12, clientY: 10 }); assert.equal(a.sent.length, 1);
    a.move({ clientX: 60, clientY: 10 }); a.up({ clientX: 60, clientY: 10 });
    assert.equal(a.sent.length, 2); assert.equal(a.sent[1]!.clientX, 10); assert.equal(a.opened.length, 1);

    // Alt 点击交给 CLI，且不带 Alt；xterm 自身的激活也不生效。
    a.down({ ...at, altKey: true }); assert.equal(a.sent.length, 3); assert.equal(a.sent[2]!.altKey, false);
    assert.equal(a.up({ ...at, altKey: true }).altKey, false);
    a.tracked.activate({} as MouseEvent, 'u'); assert.equal(a.opened.length, 1);

    // 触屏查询到链接后，由调用方决定打开还是交给 CLI。
    assert.equal(a.handle.tapAt(150, 10), undefined);
    a.handle.tapAt(10, 10)!.open(); assert.equal(a.opened.length, 2);
    // 每格 10×20：偏两格或一行算点中，再远不算；未允许邻近时只认准确位置。
    for (const [x, y, hit] of [[115, 10, true], [10, 35, true], [115, 35, true], [125, 10, false], [10, 45, false]] as const) {
      assert.equal(!!a.handle.tapAt(x, y, true), hit, `${x},${y}`); assert.equal(a.handle.tapAt(x, y), undefined);
    }
    a.clicks.forward(() => a.down(at)); assert.equal(a.sent.length, 4);

    // CLI 没有接管鼠标时不拦截，由 xterm 激活链接。
    const b = setup('none'); b.down(at); b.up(at); assert.equal(b.sent.length, 1);
    b.tracked.activate({} as MouseEvent, 'u'); assert.deepEqual(b.opened, ['u']);
  } finally {
    for (const [name, value] of [['MouseEvent', previous], ['navigator', platform]] as const) if (value) Object.defineProperty(globalThis, name, value); else Reflect.deleteProperty(globalThis, name);
  }
});
