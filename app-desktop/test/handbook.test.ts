// Rendering of the built-in handbooks (md.tsx exists once per app, both must behave the same).
import { readFileSync } from 'node:fs';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderMarkdown as webMarkdown } from '../../app/src/lib/md';
import { renderMarkdown as appMarkdown } from '../src/lib/md';

describe.each([['web', webMarkdown], ['apps', appMarkdown]])('handbook rendering (%s)', (_name, render) => {
  const html = (md: string) => renderToStaticMarkup(createElement(Fragment, null, ...render(md))).replace(/ class="[^"]*"/g, '');

  it('keeps wrapped lines inside their list item', () => {
    expect(html('- eins\n  geht weiter\n- zwei')).toBe('<ul><li>eins geht weiter</li><li>zwei</li></ul>');
    expect(html('1. eins\n   geht weiter\n2. zwei')).toBe('<ol><li>eins geht weiter</li><li>zwei</li></ol>');
  });

  it('joins formatting that spans two lines', () => {
    expect(html('- ein **fetter\n  Text**')).toBe('<ul><li>ein <strong>fetter Text</strong></li></ul>');
  });

  it('ends the item at a blank line, a code block and unindented text', () => {
    expect(html('- eins\n\nAbsatz')).toBe('<ul><li>eins</li></ul><p>Absatz</p>');
    expect(html('- eins\n  ```\n  code\n  ```')).toContain('<ul><li>eins</li></ul><pre>');
    expect(html('- eins\nAbsatz')).toBe('<ul><li>eins</li></ul><p>Absatz</p>');
  });

  it.each(['ANWENDERHANDBUCH', 'ADMINISTRATORHANDBUCH'])('leaves no torn list in %s', (file) => {
    const md = readFileSync(new URL(`../../app/src/assets/handbooks/${file}.md`, import.meta.url), 'utf8');
    const lines = md.split('\n');
    const torn = lines.filter((l, i) => /^\s*([-*]|\d+[.)])\s/.test(lines[i - 1] ?? '') && /^\s+[^\s|`>-]/.test(l) && !/^\s*\d+[.)]\s/.test(l));
    expect(torn.length).toBeGreaterThan(0);
    const out = html(md);
    for (const l of torn) {
      const start = l.trim().split(/[`*[\]&"<>']/)[0].slice(0, 25);
      if (start.length > 12) expect(out).not.toContain(`<p>${start}`);
    }
  });
});
