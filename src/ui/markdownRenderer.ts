/**
 * Self-contained, XSS-safe Markdown-to-HTML renderer.
 * All helpers live inside `renderMarkdownToHtml` so it can be both unit-tested in Node
 * and serialized directly into the VS Code webview script without code duplication.
 */
export function renderMarkdownToHtml(markdown: string): string {
  const escapeHtml = (str: string): string =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const formatInline = (raw: string): string => {
    const codeTokens: string[] = [];
    let escaped = escapeHtml(raw).replace(/`([^`\n]+)`/g, (_m, code: string) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    escaped = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

    return escaped.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeTokens[Number(idxStr)] ?? '');
  };

  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inCodeBlock = false;
  let codeLang = '';
  let codeLines: string[] = [];

  type ListFrame = { tag: 'ul' | 'ol'; indent: number };
  const listStack: ListFrame[] = [];

  const closeListsToIndent = (targetIndent: number) => {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent >= targetIndent) {
      const frame = listStack.pop()!;
      out.push(`</${frame.tag}>`);
    }
  };

  const closeAllLists = () => closeListsToIndent(-1);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fenceMatch = line.match(/^```([\w-]*)\s*$/);
    if (fenceMatch) {
      closeAllLists();
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLang = fenceMatch[1] || '';
        codeLines = [];
      } else {
        const langAttr = codeLang ? ` data-lang="${escapeHtml(codeLang)}"` : '';
        out.push(`<pre class="md-pre"${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCodeBlock = false;
        codeLang = '';
        codeLines = [];
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeAllLists();
      continue;
    }

    if (/^([-*_]){3,}$/.test(trimmed)) {
      closeAllLists();
      out.push('<hr />');
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeAllLists();
      const level = Math.min(headingMatch[1].length + 1, 5);
      out.push(`<h${level}>${formatInline(headingMatch[2].trim())}</h${level}>`);
      continue;
    }

    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      const indent = ulMatch[1].length;
      while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
        out.push(`</${listStack.pop()!.tag}>`);
      }
      if (listStack.length === 0 || listStack[listStack.length - 1].indent < indent || listStack[listStack.length - 1].tag !== 'ul') {
        if (listStack.length > 0 && listStack[listStack.length - 1].indent === indent && listStack[listStack.length - 1].tag !== 'ul') {
          out.push(`</${listStack.pop()!.tag}>`);
        }
        listStack.push({ tag: 'ul', indent });
        out.push('<ul>');
      }
      out.push(`<li>${formatInline(ulMatch[2])}</li>`);
      continue;
    }

    const olMatch = line.match(/^(\s*)\d+\.\s+(.+)$/);
    if (olMatch) {
      const indent = olMatch[1].length;
      while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
        out.push(`</${listStack.pop()!.tag}>`);
      }
      if (listStack.length === 0 || listStack[listStack.length - 1].indent < indent || listStack[listStack.length - 1].tag !== 'ol') {
        if (listStack.length > 0 && listStack[listStack.length - 1].indent === indent && listStack[listStack.length - 1].tag !== 'ol') {
          out.push(`</${listStack.pop()!.tag}>`);
        }
        listStack.push({ tag: 'ol', indent });
        out.push('<ol>');
      }
      out.push(`<li>${formatInline(olMatch[2])}</li>`);
      continue;
    }

    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      closeAllLists();
      out.push(`<blockquote>${formatInline(quoteMatch[1])}</blockquote>`);
      continue;
    }

    closeAllLists();
    out.push(`<p>${formatInline(trimmed)}</p>`);
  }

  if (inCodeBlock) {
    out.push(`<pre class="md-pre"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  closeAllLists();

  return out.join('\n');
}
