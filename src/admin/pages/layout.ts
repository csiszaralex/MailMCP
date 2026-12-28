import { html, type SafeHtml } from '../../html.js';
import type { Language, Texts } from '../texts/index.js';

/** A message for the next page shown, once. */
export interface Flash {
  /** Without one the message is neither good nor bad news. */
  tone?: 'ok' | 'bad';
  text: string;
  /** The token the Undo button posts to /undo. */
  undo?: string;
  /** For the overview: the cells to mark as changed. */
  changed?: readonly string[];
}

export interface PageContext {
  t: Texts;
  language: Language;
  /** Null follows the system. */
  theme: 'light' | 'dark' | null;
  /** Where the language switch comes back to. */
  path: string;
  flash: Flash | null;
}

/** Line icons on a 20x20 grid; pages refer to them with icon(). */
const SPRITE = html`<svg width="0" height="0" class="sprite" aria-hidden="true">
  <defs>
    <symbol id="i-eye" viewBox="0 0 20 20">
      <path d="M1.8 10S4.8 4.4 10 4.4 18.2 10 18.2 10 15.2 15.6 10 15.6 1.8 10 1.8 10Z" />
      <circle cx="10" cy="10" r="2.5" />
    </symbol>
    <symbol id="i-pen" viewBox="0 0 20 20">
      <path
        d="m3 17 .9-3.9L13.6 3.4a1.7 1.7 0 0 1 2.4 0l.6.6a1.7 1.7 0 0 1 0 2.4L6.9 16.1 3 17ZM11.8 5.2l3 3"
      />
    </symbol>
    <symbol id="i-mail" viewBox="0 0 20 20">
      <rect x="2" y="4" width="16" height="12" rx="1.8" />
      <path d="m2.6 5.4 7.4 5.8 7.4-5.8" />
    </symbol>
    <symbol id="i-copy" viewBox="0 0 20 20">
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <path d="M13 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
    </symbol>
    <symbol id="i-check" viewBox="0 0 20 20"><path d="m4 10.5 4 4 8-9" /></symbol>
    <symbol id="i-exit" viewBox="0 0 20 20">
      <path d="M8 3H4.5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1H8M13 6.5 16.5 10 13 13.5M16 10H8" />
    </symbol>
    <symbol id="i-plus" viewBox="0 0 20 20"><path d="M10 4v12M4 10h12" /></symbol>
    <symbol id="i-open" viewBox="0 0 20 20"><path d="m5 7.5 5 5 5-5" /></symbol>
    <symbol id="i-x" viewBox="0 0 20 20"><path d="m5.5 5.5 9 9m0-9-9 9" /></symbol>
    <symbol id="i-sun" viewBox="0 0 20 20">
      <circle cx="10" cy="10" r="3.4" />
      <path
        d="M10 1.8v2M10 16.2v2M1.8 10h2M16.2 10h2M4.2 4.2l1.4 1.4M14.4 14.4l1.4 1.4M4.2 15.8l1.4-1.4M14.4 5.6l1.4-1.4"
      />
    </symbol>
    <symbol id="i-moon" viewBox="0 0 20 20">
      <path d="M16.8 11.8A7.2 7.2 0 0 1 8.2 3.2a7.2 7.2 0 1 0 8.6 8.6Z" />
    </symbol>
    <symbol id="i-down" viewBox="0 0 20 20"><path d="M10 3.5v13m-5-5 5 5 5-5" /></symbol>
    <symbol id="i-right" viewBox="0 0 20 20"><path d="M3.5 10h13m-5-5 5 5-5 5" /></symbol>
    <symbol id="i-left" viewBox="0 0 20 20"><path d="M12.5 4.5 7 10l5.5 5.5" /></symbol>
    <symbol id="i-funnel" viewBox="0 0 20 20">
      <path d="M3 4h14l-5.5 6.6v5.2l-3 1.4v-6.6L3 4Z" />
    </symbol>
    <symbol id="i-grip" viewBox="0 0 20 20">
      <path d="M7.5 5v.01M12.5 5v.01M7.5 10v.01M12.5 10v.01M7.5 15v.01M12.5 15v.01" />
    </symbol>
    <symbol id="i-warn" viewBox="0 0 20 20">
      <path d="M10 2.8 18 16.8H2L10 2.8ZM10 8v4M10 14.2v.3" />
    </symbol>
  </defs>
</svg>`;

export type IconName =
  | 'eye'
  | 'pen'
  | 'mail'
  | 'copy'
  | 'check'
  | 'exit'
  | 'plus'
  | 'open'
  | 'x'
  | 'sun'
  | 'moon'
  | 'down'
  | 'right'
  | 'left'
  | 'funnel'
  | 'grip'
  | 'warn';

export function icon(name: IconName, extra = ''): SafeHtml {
  return html`<svg class="icon ${extra}" aria-hidden="true"><use href="#i-${name}" /></svg>`;
}

/** The most accounts site.css has a board width for. */
const SIZED_ACCOUNTS = 12;

/** The class of the overview table; an inline style could not pass the CSP (D70). */
export function accountsClass(accounts: number): string {
  return accounts > SIZED_ACCOUNTS ? 'accounts-many' : `accounts-${String(accounts)}`;
}

/** site.js closes it when the ring has run out. */
function toast(t: Texts, { tone, text, undo }: Flash): SafeHtml {
  return html`<div class="toast ${tone}">
    ${tone !== undefined && icon(tone === 'ok' ? 'check' : 'warn')}
    <div>
      <p>${text}</p>
      ${
        undo !== undefined &&
        html`<form method="post" action="/undo" data-live>
          <button class="btn small" name="token" value="${undo}">${t.undo}</button>
        </form>`
      }
    </div>
    <button type="button" class="toast-x" aria-label="${t.close}">
      <svg class="ring" viewBox="0 0 36 36" aria-hidden="true">
        <circle cx="18" cy="18" r="15.5" />
        <circle class="run" cx="18" cy="18" r="15.5" pathLength="100" />
      </svg>
      ${icon('x')}
    </button>
  </div>`;
}

export function documentHead(title: string, script: string): SafeHtml {
  return html`<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${title} | MailMCP</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="stylesheet" href="/site.css" />
    <script src="/${script}" type="module"></script>
  </head>`;
}

/** A whole document. A bare one, for the sign-in page, has no way into the pages behind it. */
export function layout(
  ctx: PageContext,
  title: string,
  body: SafeHtml,
  options: { bare?: boolean } = {},
): string {
  const { t, language, theme, path, flash } = ctx;
  const bare = options.bare ?? false;
  const other = language === 'hu' ? 'en' : 'hu';
  const page = html`<html lang="${language}" ${theme !== null && html`data-theme="${theme}"`}>
    ${documentHead(title, 'site.js')}
    <body>
      ${SPRITE}
      <header class="top">
        <a class="brand" href="/">${icon('mail')}<span>MailMCP</span></a>
        ${
          !bare &&
          html`<nav>
            <a class="btn small" href="/accounts/new">${icon('plus')}${t.addAccount}</a>
            <a class="btn small primary" href="/endpoints/new">${icon('plus')}${t.newEndpoint}</a>
          </nav>`
        }
        <div class="top-end">
          <form method="post" action="/language">
            <input type="hidden" name="back" value="${path}" />
            <button
              class="lang"
              name="lang"
              value="${other}"
              lang="${other}"
              aria-label="${t.switchLanguage}"
              title="${t.switchLanguage}"
            >
              <span ${language === 'hu' && html`class="on"`}>HU</span>
              <span ${language === 'en' && html`class="on"`}>EN</span>
            </button>
          </form>
          <button
            type="button"
            class="theme"
            role="switch"
            aria-label="${t.theme}"
            title="${t.themeTip}"
          >
            ${icon('sun')}${icon('moon')}
          </button>
          ${
            !bare &&
            html`<form method="post" action="/sign-out">
              <button class="btn small signout" aria-label="${t.signOut}">
                ${icon('exit')}<span>${t.signOut}</span>
              </button>
            </form>`
          }
        </div>
      </header>
      <main class="${bare && 'bare'}">${body}</main>
      <div class="toasts" role="status">${flash !== null && toast(t, flash)}</div>
      <div id="say" class="sr" role="status"></div>
      <template id="copy-failed">${toast(t, { tone: 'bad', text: t.copyFailed })}</template>
    </body>
  </html>`;
  return `<!doctype html>${page.text}`;
}
