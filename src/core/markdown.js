/**
 * Safe, zero-dependency Markdown -> HTML renderer (MV3 CSP compliant).
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInlineTextOnly(s) {
  // Bold
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Italic
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  // Strikethrough
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return s;
}

function renderInline(text) {
  let raw = String(text ?? '');
  // 1. Inline code first on raw text (protect content inside backticks)
  const codeSlots = [];
  raw = raw.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code class="md-inline-code">${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 2. Validate & protect HTTP(S) links on raw text BEFORE HTML escaping so apostrophes/amps never corrupt URL parsing
  const linkSlots = [];
  raw = raw.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, rawHref) => {
    if (/\u0000/.test(rawHref)) return `[${label}](${rawHref})`;
    let safeHref = '';
    try {
      const u = new URL(rawHref);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        safeHref = escapeHtml(u.toString());
      }
    } catch {
      safeHref = '';
    }
    if (!safeHref) return `[${label}](${rawHref})`;
    const idx = linkSlots.length;
    const formattedLabel = renderInlineTextOnly(escapeHtml(label));
    linkSlots.push(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${formattedLabel}</a>`);
    return `\u0000LINK${idx}\u0000`;
  });

  // 3. Escape remaining non-slot text, then apply bold/italic/strike
  let s = escapeHtml(raw);
  s = renderInlineTextOnly(s);

  // 4. Restore links first, then inline code (works even for code inside link labels)
  s = s.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => linkSlots[Number(idx)] || '');
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
  return s;
}

function isTableStart(lines, idx) {
  return (
    idx + 1 < lines.length &&
    lines[idx].includes('|') &&
    /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[idx + 1])
  );
}

export function renderMarkdown(md) {
  if (!md || typeof md !== 'string') return '';
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (match CommonMark fence length >= opening backticks; allow multi-word info strings)
    const fenceM = line.match(/^\s*(`{3,})(.*)$/);
    if (fenceM) {
      const openLen = fenceM[1].length;
      const lang = escapeHtml((fenceM[2] || '').trim().split(/\s+/)[0] || '');
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const closeM = lines[i].match(/^\s*(`{3,})\s*$/);
        if (closeM && closeM[1].length >= openLen) break;
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(
        `<pre class="md-pre"><code class="md-code" data-lang="${lang}">${escapeHtml(codeLines.join('\n'))}</code></pre>`,
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Headings (H1-H6; require non-empty trimmed heading text)
    const headingM = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingM && headingM[2].trim()) {
      const lvl = headingM[1].length;
      const tag = `h${Math.min(6, lvl + 1)}`;
      out.push(`<${tag} class="md-h md-h${lvl}">${renderInline(headingM[2].trim())}</${tag}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line.trim())) {
      out.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="md-quote">${renderMarkdown(qLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Markdown table
    if (isTableStart(lines, i)) {
      const parseRow = (r) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInline(r[ci] || '')}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      out.push(`<ul class="md-ul">${items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      out.push(`<ol class="md-ol">${items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraph (coalesce contiguous plain text lines; guarantee forward progress)
    const isBlockStart = (ln) =>
      /^\s*```/.test(ln) ||
      (/^#{1,6}\s+\S/.test(ln)) ||
      /^\s*>\s?/.test(ln) ||
      /^\s*[-*+]\s+/.test(ln) ||
      /^\s*\d+\.\s+/.test(ln) ||
      /^(\*{3,}|-{3,}|_{3,})\s*$/.test(ln.trim());

    const pLines = [];
    while (i < lines.length && lines[i].trim() && !isTableStart(lines, i) && !isBlockStart(lines[i])) {
      pLines.push(lines[i]);
      i++;
    }
    if (pLines.length === 0) {
      // Defensive forward-progress guarantee so malformed block-like lines can never loop forever
      pLines.push(lines[i++]);
    }
    out.push(`<p class="md-p">${pLines.map(renderInline).join('<br />')}</p>`);
  }

  return out.join('\n');
}
