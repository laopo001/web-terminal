import type headless from '@xterm/headless';

type Terminal = headless.Terminal;
type Cell = ReturnType<Terminal['buffer']['active']['getNullCell']> & { hasExtendedAttrs(): number; extended: { urlId: number } };
type Line = NonNullable<ReturnType<Terminal['buffer']['active']['getLine']>> & { _line?: { _extendedAttrs?: object } };
type Core = { _oscLinkService: { getLinkData(id: number): { uri: string } | undefined }; _inputHandler: { _curAttrData: Cell } };

const closeLink = '\x1b]8;;\x1b\\';

/**
 * 序列化插件不输出 OSC 8，恢复画面后链接会丢失：CLI 自行折行的长地址只剩半截，文字链接无法点击。
 * 这里返回供插件读取的终端视图，在链接首尾格子的文字上补回标记；同一链接的各行用相同 id 关联。
 */
export function linkedTerminal(terminal: Terminal): { view: Terminal; openLink: () => string } {
  const core = (terminal as unknown as { _core: Core })._core;
  const open = (id: number) => { const uri = id ? core._oscLinkService.getLinkData(id)?.uri : undefined; return uri === undefined ? '' : `\x1b]8;id=${id};${uri}\x1b\\`; };
  // 复用的格子会残留上一格的 extended，必须先看标志位。
  const urlId = (cell: Cell | undefined) => cell?.hasExtendedAttrs() ? cell.extended.urlId : 0;
  // 插件会反复使用同几个格子对象，用到下一格前清掉上次补的标记。
  const marked = new Set<Cell>();
  // 恢复原方法而不用 delete：delete 会让对象变慢，长历史里差别明显。
  const reset = (cell: Cell) => { cell.getChars = Object.getPrototypeOf(cell).getChars; };
  const hasExtended = (line: Line) => { for (const _ in line._line?._extendedAttrs ?? { unknown: true }) return true; return false; };
  const neighbor = terminal.buffer.active.getNullCell() as Cell;
  type Buffer = Terminal['buffer']['active'];
  const wrap = (buffer: Buffer): Buffer => Object.create(buffer, {
    getLine: { value: (row: number) => {
      const line = buffer.getLine(row) as Line | undefined;
      // 绝大多数行没有链接，直接交给插件，避免拖慢长历史的快照。
      if (!line || !hasExtended(line)) { for (const cell of marked) reset(cell); marked.clear(); return line; }
      return {
        isWrapped: line.isWrapped, length: line.length, translateToString: line.translateToString.bind(line),
        getCell: (col: number, reuse?: Cell) => {
          const cell = line.getCell(col, reuse) as Cell | undefined;
          if (!cell) return cell;
          if (marked.delete(cell)) reset(cell);
          const id = urlId(cell), start = open(id), chars = cell.getChars();
          if (!start || !chars) return cell;
          const before = col > 0 ? urlId(line.getCell(col - 1, neighbor) as Cell | undefined) : 0;
          const after = urlId(line.getCell(col + cell.getWidth(), neighbor) as Cell | undefined);
          const text = (before === id ? '' : start) + chars + (after === id ? '' : closeLink);
          cell.getChars = () => text; marked.add(cell);
          return cell;
        },
      };
    } },
  }) as Buffer;
  const view = Object.create(terminal, {
    buffer: { get: () => ({ active: wrap(terminal.buffer.active), normal: wrap(terminal.buffer.normal), alternate: wrap(terminal.buffer.alternate) }) },
  }) as Terminal;
  /** 链接文字只输出了一半时，让后续输出继续属于这个链接。 */
  return { view, openLink: () => open(urlId(core._inputHandler._curAttrData)) };
}
