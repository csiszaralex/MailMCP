import { describe, expect, it } from 'vitest';
import { accountsClass, layout, type PageContext } from '../../src/admin/pages/layout.js';
import { signInPage } from '../../src/admin/pages/sign-in.js';
import { texts, type Language } from '../../src/admin/texts/index.js';
import { html } from '../../src/html.js';

function context(language: Language, over: Partial<PageContext> = {}): PageContext {
  return { t: texts[language], language, theme: null, path: '/', flash: null, ...over };
}

const FLASH = { tone: 'ok', text: '<x>saved', undo: '"token', changed: [] } as const;

const PAGES = (['hu', 'en'] as const).flatMap((language) => [
  layout(context(language, { flash: FLASH }), 'Title', html`<p>body</p>`),
  layout(context(language), 'Title', html`<p>body</p>`, { bare: true }),
  signInPage(context(language), null),
  signInPage(context(language), { kind: 'failed' }),
  signInPage(context(language), { kind: 'google' }),
  signInPage(context(language), { kind: 'blocked', retryAfterSeconds: 90 }),
]);

describe('admin pages', () => {
  it.each(PAGES)(
    'no page has an inline script, style element, style attribute or on… attribute',
    (page) => {
      const tags = page.match(/<[a-z][^>]*>/gi) ?? [];
      expect(tags.length).toBeGreaterThan(10);
      for (const tag of tags) {
        expect(tag).not.toMatch(/^<style/i);
        expect(tag).not.toMatch(/\s(style|on[a-z]+)\s*=/i);
        if (/^<script/i.test(tag)) expect(tag).toMatch(/\ssrc="\/site\.js"/);
      }
      expect(page).not.toMatch(/<script[^>]*>\s*[^<\s]/i);
    },
  );

  it('escapes the title, the path and the flash message', () => {
    const page = layout(context('hu', { path: '/"><b>', flash: FLASH }), '<i>T</i>', html``);
    expect(page).toContain('<title>&lt;i&gt;T&lt;/i&gt; | MailMCP</title>');
    expect(page).toContain('value="/&quot;&gt;&lt;b&gt;"');
    expect(page).toContain('&lt;x&gt;saved');
    expect(page).toContain('value="&quot;token"');
    expect(page).not.toMatch(/<(b|i|x)>/);
  });

  it('names the language and, only when chosen, the theme', () => {
    expect(layout(context('en'), 'T', html``)).toMatch(/<html lang="en"\s*>/);
    expect(layout(context('hu', { theme: 'dark' }), 'T', html``)).toMatch(
      /<html lang="hu" data-theme="dark"\s*>/,
    );
  });

  it('leaves the account and endpoint actions off a bare page', () => {
    const full = layout(context('hu'), 'T', html``);
    const bare = layout(context('hu'), 'T', html``, { bare: true });
    for (const url of ['/accounts/new', '/endpoints/new', '/sign-out']) {
      expect(full).toContain(`"${url}"`);
      expect(bare).not.toContain(`"${url}"`);
    }
    expect(bare).toContain('action="/language"');
  });

  it('has a sign-in form that says why it was refused', () => {
    const hu = context('hu');
    expect(signInPage(hu, null)).toContain('action="/sign-in"');
    expect(signInPage(hu, null)).not.toContain('role="alert"');
    expect(signInPage(hu, { kind: 'failed' })).toContain(texts.hu.signInFailed);
    expect(signInPage(hu, { kind: 'blocked', retryAfterSeconds: 90 })).toContain(
      texts.hu.signInBlocked(90),
    );
  });

  it('widens the board by the number of accounts, up to twelve', () => {
    expect(accountsClass(1)).toBe('accounts-1');
    expect(accountsClass(12)).toBe('accounts-12');
    expect(accountsClass(13)).toBe('accounts-many');
  });
});
