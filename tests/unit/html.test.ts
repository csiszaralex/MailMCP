import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { html, SafeHtml } from '../../src/html.js';

describe('html', () => {
  it('escapes every interpolated value, also in attributes', () => {
    const bad = `<a href="x" title='y'>&`;
    const escaped = '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;';
    expect(html`<p title="${bad}">${bad}</p>`.text).toBe(`<p title="${escaped}">${escaped}</p>`);
    expect(html`${0} ${12}`.text).toBe('0 12');
  });

  it('keeps nested html as it is', () => {
    const inner = html`<b>${'<'}</b>`;
    expect(inner).toBeInstanceOf(SafeHtml);
    expect(html`<p>${inner}</p>`.text).toBe('<p><b>&lt;</b></p>');
  });

  it('joins arrays and drops false, null and undefined', () => {
    const items = ['a', '<'].map((x) => html`<i>${x}</i>`);
    expect(html`<p>${items}</p>`.text).toBe('<p><i>a</i><i>&lt;</i></p>');
    expect(html`[${false}${null}${undefined}${[]}]`.text).toBe('[]');
  });

  it('is the only place that turns a plain string into SafeHtml', () => {
    const makers = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => readFileSync(join('src', file), 'utf8').includes('new SafeHtml'));
    expect(makers).toEqual(['html.ts']);
  });
});
