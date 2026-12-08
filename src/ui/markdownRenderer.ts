/**
 * Self-contained, XSS-safe Markdown-to-HTML renderer with clickable workspace file:line links.
 * All helpers live inside `renderMarkdownToHtml` so it can be both unit-tested in Node
 * and serialized directly into the VS Code webview script without code duplication.
 */
export function renderMarkdownToHtml(
  markdown: string,
  options?: { inlineOnly?: boolean }
): string {
  const escapeHtml = (str: string): string =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const FILE_EXT_RE =
    /^(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php|json|ya?ml|toml|ini|md|mdx|txt|html|css|scss|sass|less|sql|sh|bash|zsh|ps1|xml|vue|svelte|astro|prisma|kt|kts|swift|dart|scala|c|cc|cpp|h|hpp|env|tf|hcl|proto|graphql|gql|gradle|csproj|sln|lock)$/i;

  const makeFileLink = (
    filePath: string,
    startLine?: string,
    endLine?: string,
    customLabelHtml?: string
  ): string => {
    const cleanFile = filePath.replace(/\\/g, '/');
    const baseName = cleanFile.split('/').pop() || cleanFile;
    const linePart = startLine
      ? ` <span class="file-line">:${escapeHtml(startLine)}${endLine ? `-${escapeHtml(endLine)}` : ''}</span>`
      : '';
    const usePillLabel =
      !customLabelHtml ||
      customLabelHtml === cleanFile ||
      customLabelHtml === baseName ||
      customLabelHtml.startsWith(`${baseName}:`) ||
      customLabelHtml.startsWith(`${cleanFile}:`);
    const displayHtml = usePillLabel
      ? `<span class="file-name">${escapeHtml(baseName)}</span>${linePart}`
      : `${customLabelHtml}${linePart}`;
    const title = startLine
      ? `Open ${cleanFile} at line ${startLine}`
      : `Open ${cleanFile}`;
    return (
      `<a href="#" class="file-link" data-file="${escapeHtml(cleanFile)}"` +
      (startLine ? ` data-line="${escapeHtml(startLine)}"` : '') +
      (endLine ? ` data-end-line="${escapeHtml(endLine)}"` : '') +
      ` title="${escapeHtml(title)}">${displayHtml}</a>`
    );
  };

  const formatInline = (raw: string): string => {
    const tokens: string[] = [];
    const stash = (html: string): string => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000TOK${idx}\u0000`;
    };

    let text = escapeHtml(raw).replace(/`([^`\n]+)`/g, (_m, code: string) => {
      const fileMatch = code.match(
        /^((?:\[[a-zA-Z0-9_.-]+\]|[a-zA-Z0-9_./\\()-])+\.([a-zA-Z0-9]{1,8}))(?::(\d+)(?::\d+|-(\d+)(?::\d+)?)?|#L(\d+)(?:-L?(\d+))?|\((\d+)(?:,\s*\d+)?\)|(?:\s*[,(]?\s*lines?\s+(\d+)(?:\s*(?:-|to)\s*(\d+))?\)?))?$/i
      );
      if (fileMatch && FILE_EXT_RE.test(fileMatch[2]) && !code.includes('://')) {
        const startLine = fileMatch[3] || fileMatch[5] || fileMatch[7] || fileMatch[8];
        const endLine = fileMatch[4] || fileMatch[6] || fileMatch[9];
        return stash(makeFileLink(fileMatch[1], startLine, endLine));
      }
      return stash(`<code>${code}</code>`);
    });

    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
      return stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    });

    text = text.replace(/\[([^\]]+)\]\((file:\/\/\/?[^\s)]+)\)/g, (_m, label: string, rawUrl: string) => {
      const noScheme = rawUrl.replace(/^file:\/\/\/?/, '');
      const hashIdx = noScheme.indexOf('#');
      let rawPath = hashIdx >= 0 ? noScheme.slice(0, hashIdx) : noScheme;
      const hashPart = hashIdx >= 0 ? noScheme.slice(hashIdx + 1) : '';
      const hashLineMatch = hashPart.match(/^L(\d+)(?:-L?(\d+))?$/i);
      const colonLineMatch = rawPath.match(/:(\d+)(?::\d+|-(\d+)(?::\d+)?)?$/);
      if (colonLineMatch) {
        rawPath = rawPath.slice(0, colonLineMatch.index);
      }
      let decoded = rawPath;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        // Keep rawPath if percent-decoding fails
      }
      const startLine = hashLineMatch?.[1] || colonLineMatch?.[1];
      const endLine = hashLineMatch?.[2] || colonLineMatch?.[2];
      return stash(makeFileLink(decoded, startLine, endLine, label));
    });

    text = text.replace(
      /\[([^\]]+)\]\(((?:\[[a-zA-Z0-9_.-]+\]|[a-zA-Z0-9_./\\-])+\.([a-zA-Z0-9]{1,8}))(?::(\d+)(?::\d+|-(\d+)(?::\d+)?)?|#L(\d+)(?:-L?(\d+))?)?\)/g,
      (full, label: string, relPath: string, ext: string, cStart?: string, cEnd?: string, hStart?: string, hEnd?: string) => {
        if (!FILE_EXT_RE.test(ext)) {
          return full;
        }
        return stash(makeFileLink(relPath, cStart || hStart, cEnd || hEnd, label));
      }
    );

    text = text.replace(
      /(^|[\s(\[*]|&quot;|&#39;|&lt;|&gt;)((?:\[[a-zA-Z0-9_.-]+\]|[a-zA-Z0-9_./\\-])+\.([a-zA-Z0-9]{1,8}))(?::(\d+)(?::\d+|-(\d+)(?::\d+)?)?|#L(\d+)(?:-L?(\d+))?|\((\d+)(?:,\s*\d+)?\)|(?:\s*[,(]?\s*lines?\s+(\d+)(?:\s*(?:-|to)\s*(\d+))?\)?))?(?=[\s),.;:!?\]]|&quot;|&#39;|&lt;|&gt;|[*]|$)/gi,
      (
        full,
        prefix: string,
        filePath: string,
        ext: string,
        cStart?: string,
        cEnd?: string,
        hStart?: string,
        hEnd?: string,
        pStart?: string,
        wStart?: string,
        wEnd?: string
      ) => {
        if (!FILE_EXT_RE.test(ext)) {
          return full;
        }
        const startLine = cStart || hStart || pStart || wStart;
        const endLine = cEnd || hEnd || wEnd;
        const hasSlash = filePath.includes('/') || filePath.includes('\\');
        if (!startLine && !hasSlash) {
          return full;
        }
        return `${prefix}${stash(makeFileLink(filePath, startLine, endLine))}`;
      }
    );

    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

    return text.replace(/\u0000TOK(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number(idxStr)] ?? '');
  };

  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (options && options.inlineOnly) {
    return lines.map((line) => formatInline(line)).join('\n');
  }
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
