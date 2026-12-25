// Minimal markdown renderer for the built-in handbooks (no dependency):
// headings, hr, fenced code, unordered/ordered lists, tables, blockquotes,
// bold/italic/inline-code/links. Everything else renders as paragraphs.
import type { ReactNode } from 'react';

/** Inline formatting (bold, italic, code, links) for one text run. */
function inline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  // Split off inline code first so other rules do not touch its content.
  const parts = text.split(/(`[^`]+`)/g);
  parts.forEach((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      out.push(
        <code key={`${keyPrefix}-c${i}`} className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[0.85em] text-stone-800">
          {part.slice(1, -1)}
        </code>
      );
      return;
    }
    // Then links [text](url), then **bold**, then *italic*.
    const rest = part;
    let j = 0;
    const linkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
    let m: RegExpExecArray | null;
    const pieces: ReactNode[] = [];
    let last = 0;
    while ((m = linkRe.exec(rest))) {
      if (m.index > last) pieces.push(boldItalic(rest.slice(last, m.index), `${keyPrefix}-l${i}-${j++}`));
      pieces.push(
        <a key={`${keyPrefix}-a${i}-${j++}`} href={m[2]} target="_blank" rel="noreferrer" className="text-brand underline hover:text-brand-dark">
          {m[1]}
        </a>
      );
      last = m.index + m[0].length;
    }
    if (last < rest.length) pieces.push(boldItalic(rest.slice(last), `${keyPrefix}-l${i}-${j++}`));
    out.push(...pieces);
  });
  return out;
}

function boldItalic(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let m: RegExpExecArray | null;
  let last = 0;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(<strong key={`${keyPrefix}-b${k++}`}>{m[1]}</strong>);
    else out.push(<em key={`${keyPrefix}-i${k++}`}>{m[2]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Collects the list items from line `i`; indented lines continue the item above. */
function listItems(lines: string[], i: number, marker: RegExp): { items: string[]; next: number } {
  const items: string[] = [];
  while (i < lines.length && marker.test(lines[i].trim())) {
    const item = [lines[i++].trim().replace(marker, '')];
    while (i < lines.length && /^\s+\S/.test(lines[i]) && !/^([-*]\s|\d+[.)]\s|```|\||>)/.test(lines[i].trim())) item.push(lines[i++].trim());
    items.push(item.join(' '));
  }
  return { items, next: i };
}

/** Renders the handbook markdown into React blocks. */
export function renderMarkdown(src: string): ReactNode[] {
  const lines = src.split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block.
    if (line.trim().startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) buf.push(lines[i++]);
      i++;
      out.push(
        <pre key={`f${i}`} className="overflow-x-auto rounded-md border border-stone-200 bg-stone-50 p-3 text-xs leading-relaxed">
          <code>{buf.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Table (header row with | separator row |---|).
    if (/^\|.*\|\s*$/.test(line.trim()) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1].trim())) {
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(line.trim());
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i].trim())) rows.push(cells(lines[i++].trim()));
      out.push(
        <div key={`t${i}`} className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>{head.map((c, k) => <th key={k} className="border-b border-stone-300 px-2 py-1.5 font-semibold">{inline(c, `th${k}`)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, rr) => (
                <tr key={rr}>{r.map((c, k) => <td key={k} className="border-b border-stone-200 px-2 py-1.5 align-top">{inline(c, `td${rr}-${k}`)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings.
    const h = /^(#{1,4})\s+(.*)$/.exec(line.trim());
    if (h) {
      const level = h[1].length;
      const cls = [
        'text-xl font-bold mt-4 mb-2',
        'text-lg font-semibold mt-4 mb-2',
        'text-base font-semibold mt-3 mb-1.5',
        'text-sm font-semibold mt-2 mb-1',
      ][level - 1];
      const Tag = (['h1', 'h2', 'h3', 'h4'] as const)[level - 1];
      out.push(<Tag key={`h${i}`} className={cls}>{inline(h[2], `hh${i}`)}</Tag>);
      i++;
      continue;
    }

    // Horizontal rule.
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      out.push(<hr key={`r${i}`} className="my-4 border-stone-200" />);
      i++;
      continue;
    }

    // Unordered list.
    if (/^[-*]\s+/.test(line.trim())) {
      const { items, next } = listItems(lines, i, /^[-*]\s+/);
      i = next;
      out.push(
        <ul key={`u${i}`} className="my-2 list-disc space-y-1 pl-6 text-sm text-stone-700">
          {items.map((t, k) => <li key={k}>{inline(t, `ul${k}`)}</li>)}
        </ul>
      );
      continue;
    }

    // Ordered list.
    if (/^\d+[.)]\s+/.test(line.trim())) {
      const { items, next } = listItems(lines, i, /^\d+[.)]\s+/);
      i = next;
      out.push(
        <ol key={`o${i}`} className="my-2 list-decimal space-y-1 pl-6 text-sm text-stone-700">
          {items.map((t, k) => <li key={k}>{inline(t, `ol${k}`)}</li>)}
        </ol>
      );
      continue;
    }

    // Blockquote.
    if (line.trim().startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) buf.push(lines[i++].trim().slice(1).trim());
      out.push(
        <blockquote key={`q${i}`} className="my-2 border-l-4 border-stone-300 pl-3 text-sm italic text-stone-600">
          {inline(buf.join(' '), `bq${i}`)}
        </blockquote>
      );
      continue;
    }

    // Blank line.
    if (line.trim() === '') { i++; continue; }

    // Paragraph (merge until blank line).
    const buf: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,4}\s|\||([-*]\s)|(\d+[.)]\s)|>|\s*```|(-{3,}|\*{3,}))/.test(lines[i])) {
      buf.push(lines[i++].trim());
    }
    out.push(<p key={`p${i}`} className="my-1.5 text-sm leading-relaxed text-stone-700">{inline(buf.join(' '), `pp${i}`)}</p>);
  }
  return out;
}
