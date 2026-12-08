export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'paragraph'; text: string };

export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'bold'; value: string }
  | { type: 'italic'; value: string }
  | { type: 'code'; value: string }
  | { type: 'link'; label: string; href: string };

export function sanitizeLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (/^(https?:\/\/|mailto:|#)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function parseInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push({ type: 'bold', value: raw.slice(2, -2) });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ type: 'code', value: raw.slice(1, -1) });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push({ type: 'italic', value: raw.slice(1, -1) });
    } else if (raw.startsWith('[')) {
      const m = raw.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m) {
        const safe = sanitizeLinkUrl(m[2]);
        if (safe) tokens.push({ type: 'link', label: m[1], href: safe });
        else tokens.push({ type: 'text', value: m[1] });
      } else {
        tokens.push({ type: 'text', value: raw });
      }
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return tokens;
}

export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const segments = content.split(/(```[\s\S]*?```)/g);

  for (const segment of segments) {
    if (!segment) continue;
    if (segment.startsWith('```') && segment.endsWith('```')) {
      const lines = segment.slice(3, -3).split('\n');
      const lang = lines[0]?.trim() || 'code';
      const code = lines.slice(1).join('\n');
      blocks.push({ type: 'code', lang, code });
      continue;
    }

    const lines = segment.split('\n');
    let listItems: string[] = [];
    let listOrdered = false;
    let paraLines: string[] = [];

    const flushList = () => {
      if (listItems.length > 0) {
        blocks.push({ type: 'list', ordered: listOrdered, items: listItems });
        listItems = [];
      }
    };
    const flushPara = () => {
      if (paraLines.length > 0) {
        blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
        paraLines = [];
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushList();
        flushPara();
        continue;
      }
      if (trimmed.startsWith('### ')) {
        flushList();
        flushPara();
        blocks.push({ type: 'heading', level: 3, text: trimmed.slice(4) });
        continue;
      }
      if (trimmed.startsWith('## ')) {
        flushList();
        flushPara();
        blocks.push({ type: 'heading', level: 2, text: trimmed.slice(3) });
        continue;
      }
      if (trimmed.startsWith('# ')) {
        flushList();
        flushPara();
        blocks.push({ type: 'heading', level: 1, text: trimmed.slice(2) });
        continue;
      }
      const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
      if (ulMatch) {
        flushPara();
        if (listItems.length > 0 && listOrdered) flushList();
        listOrdered = false;
        listItems.push(ulMatch[1]);
        continue;
      }
      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        flushPara();
        if (listItems.length > 0 && !listOrdered) flushList();
        listOrdered = true;
        listItems.push(olMatch[1]);
        continue;
      }
      flushList();
      paraLines.push(line);
    }

    flushList();
    flushPara();
  }

  return blocks;
}
