/** 直接粘贴到终端的长文本分段发送，不拆开代理对。 */
export function splitInput(data: string, size = 64 * 1024): string[] {
  const parts: string[] = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(data.length, start + size);
    if (end < data.length && /[\ud800-\udbff]/.test(data[end - 1]!)) end--;
    parts.push(data.slice(start, end)); start = end;
  }
  return parts;
}

export function pasteText(text: string, bracketedPaste: boolean): string {
  const normalized = text.replace(/\r?\n/g, '\r');
  return bracketedPaste ? `\x1b[200~${normalized}\x1b[201~` : normalized;
}

/** Enter 在粘贴结束标记之外，TUI 才会将其识别为提交。 */
export function draftSubmission(text: string, bracketedPaste: boolean): string {
  return pasteText(text, bracketedPaste) + '\r';
}
