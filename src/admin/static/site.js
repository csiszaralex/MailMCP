// Dialogs, the theme, copying and the warning before leaving need this file (D72); reading, saving and signing in do not.
// It also keeps the place on a change and guards the inputs. No check of the server relies on it.
// Handlers sit on the document, so parts swapped in by a live form need no wiring.
// The CSP allows no inline script or style and no eval (D70): set attributes and classes only.

import { startFilters } from './filter.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const on = (type, sel, fn, opt) =>
  document.addEventListener(
    type,
    (e) => {
      const el = e.target.closest?.(sel);
      if (el) fn(el, e);
    },
    opt,
  );
const LEVELS = ['none', 'read', 'draft', 'send'];
const root = document.documentElement;
root.classList.add('js');

// Theme: follows the system until switched, then a cookie keeps it (the server reads it, so no flash).
const dark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : dark.matches);
const showTheme = () => $('.theme').setAttribute('aria-checked', isDark());
on('click', '.theme', () => {
  root.dataset.theme = isDark() ? 'light' : 'dark';
  document.cookie = `theme=${root.dataset.theme}; path=/; max-age=31536000; samesite=strict`;
  showTheme();
});
dark.addEventListener('change', showTheme);
showTheme();

// Dialogs
on('click', '[data-dialog]', (b) => document.getElementById(b.dataset.dialog).showModal());
on('click', '[data-close]', (b) => b.closest('dialog').close());
on('click', 'dialog', (d, e) => {
  if (e.target === d) d.close();
});

// Toast: the ring's CSS animation is the timer; hovering or focusing pauses it in the CSS.
const showToast = (el) => $('.toasts').replaceChildren(...(el ? [el] : []));
on('click', '.toast-x', (b) => b.closest('.toast').remove());
on('animationend', '.run', (r) => r.closest('.toast').remove());
if ($('.toasts .toast')) showToast($('.toasts .toast')); // re-inserted so that the live region announces it

// Copy
on('click', '[data-copy]', async (b) => {
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
  } catch {
    showToast($('#copy-failed').content.firstElementChild.cloneNode(true));
    return;
  }
  const use = $('use', b);
  use.setAttribute('href', '#i-check');
  b.classList.add('copied');
  $('#say').textContent = b.dataset.copy;
  setTimeout(() => {
    b.classList.remove('copied');
    use.setAttribute('href', '#i-copy');
    $('#say').textContent = '';
  }, 1600);
});

// Live forms: the same POST in the background, then only the parts that differ are swapped. No reload, no scroll.
on('submit', 'form[data-live]', async (form, e) => {
  e.preventDefault();
  if (form.dataset.busy) return;
  form.dataset.busy = '1';
  const back = form.closest('[popover]')?.id;
  try {
    const r = await fetch(form.action, {
      method: 'POST',
      body: new URLSearchParams(new FormData(form, e.submitter)),
    });
    const next = new DOMParser().parseFromString(await r.text(), 'text/html');
    const parts = (d) => $$('[data-part]', d);
    const now = parts(document);
    const fresh = new Map(parts(next).map((el) => [el.dataset.part, el]));
    if (!r.ok || new URL(r.url).pathname !== location.pathname) {
      location.assign(r.url);
      return;
    }
    const same = now.length === fresh.size && now.every((el) => fresh.has(el.dataset.part));
    if (!same && $('#editor')) {
      location.reload();
      return;
    }
    // The CSP of this page was made without a way to Google, so a swapped-in button would do nothing.
    if ($('[data-google]', next) && !$('[data-google]')) {
      location.reload();
      return;
    }
    form.closest('dialog')?.close();
    if (back) document.getElementById(back).hidePopover();
    // Rows came, went or changed their URL.
    if (!same) $('main').replaceWith(document.adoptNode($('main', next)));
    else {
      for (const el of now) {
        const f = fresh.get(el.dataset.part);
        if (el.outerHTML !== f.outerHTML) el.replaceWith(document.adoptNode(f));
      }
    }
    if ($('.tester .bad')) $('#s-connection').open = true; // the fields to fix
    showToast($('.toasts .toast', next));
    const focus = back
      ? $(`[popovertarget="${back}"]`)
      : ($('.board .cell.changed') ?? $('[data-test]') ?? $('[data-part="google"] button'));
    focus?.focus({ preventScroll: true });
    refresh?.();
  } catch {
    location.reload();
  } finally {
    delete form.dataset.busy;
  }
});

// Ids and URL ends: toId() rewrites what it can, the note appears when something could not be taken.
const PLAIN = { ß: 'ss', ł: 'l', ø: 'o', đ: 'd', æ: 'ae', œ: 'oe' };
function toId(typed) {
  const plain = typed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[ßłøđæœ]/g, (c) => PLAIN[c])
    .replace(/\s/g, '-');
  const text = plain.replace(/[^a-z0-9-]/g, '');
  return { text, refused: text !== plain };
}
const suggestId = (name) =>
  toId(
    name
      .trim()
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
      .trim(),
  )
    .text.slice(0, 32)
    .replace(/-+$/, '');

on(
  'input',
  '[data-id]',
  (el, e) => {
    if (e.isComposing) return;
    const { text, refused } = toId(el.value);
    const at = toId(el.value.slice(0, el.selectionStart)).text.length;
    if (text !== el.value) {
      el.value = text;
      el.setSelectionRange(at, at);
    }
    document.getElementById(`${el.id}-refused`).hidden = !refused;
  },
  true,
);

// A switch with two segments flips wherever it is clicked. Only real pointer clicks count: arrow keys make the browser
// send a click as well, and for them the radio group already did the right thing.
let wasOn = null;
on('pointerdown', '.seg.two', (seg) => {
  wasOn = $('input:checked', seg);
});
on('click', '.seg.two', (seg, e) => {
  if (!e.detail || (e.target !== seg && e.target.tagName !== 'INPUT')) return;
  if (e.target !== seg && e.target !== wasOn) return; // the other side was clicked, the browser has switched it
  const other = $$('input', seg).find((i) => i !== wasOn);
  other.checked = true;
  other.focus({ preventScroll: true });
  other.dispatchEvent(new Event('input', { bubbles: true }));
});

// Before the focus below, which may belong into one of its lines.
const form = $('#editor');
const filters = form && startFilters(form, () => refresh());

// A link from the overview opens the filter it points to, and the section around it.
const openTarget = () => {
  const target = document.getElementById(location.hash.slice(1));
  if (!target) return;
  for (let d = target.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  target.scrollIntoView({ block: 'center' });
};
openTarget();
addEventListener('hashchange', openTarget);

// After a refused save, land on the field to fix, or on the message when no single field is at fault.
($('[aria-invalid]') ?? $('.problem'))?.focus();

// Editors
const setBar = (el, own, limit) =>
  Object.assign(el.dataset, { own, limit, eff: Math.min(own, limit) });

const refresh =
  form &&
  (() => {
    const plain = [...form.elements].filter(
      (el) => el.name && el.type !== 'hidden' && el.type !== 'submit',
    );
    const changed = (el) =>
      el.type === 'radio' || el.type === 'checkbox'
        ? el.checked !== el.defaultChecked
        : el.value !== el.defaultValue;
    const edited = [...plain.filter(changed), ...filters.edited()];
    const dirty = 'unsaved' in form.dataset || edited.length > 0;
    $('.dirty', form).hidden = !dirty;
    form.classList.toggle('is-dirty', dirty);
    for (const s of $$('.section', form)) {
      $('.mark', s).hidden = !('unsaved' in s.dataset || edited.some((el) => s.contains(el)));
    }

    if ('kind' in form.dataset) {
      // Against the saved details, which are also the tested ones: every save with other details runs a new test.
      const server = form.elements.kind.value === 'server';
      // Without data-auth there is no choice of a method.
      const google = !server && 'auth' in form.dataset && form.elements.auth.value === 'google';
      const moved =
        form.elements.kind.value !== form.dataset.kind ||
        $$('[data-identity]', form).some(
          (el) => (server || !el.closest('.if-server')) && el.value.trim() !== el.dataset.saved,
        );
      // A `held` field stands for a typed password that waits on the server. Google mode uses neither.
      const switched = 'auth' in form.dataset && google !== (form.dataset.auth === 'google');
      const typed = !google && (form.elements.password.value !== '' || 'held' in form.elements);
      const stale = moved || switched || typed;
      for (const el of $$('.tested')) el.hidden = stale;
      for (const el of $$('.tester .stale, .state .stale')) el.hidden = !stale;
      if ($('[data-test]')) $('[data-test]').disabled = stale;
      for (const el of $$('[data-go]', form)) el.hidden = !(google && moved);
      for (const el of $$('[data-stay]', form)) el.hidden = google && moved;
      if ($('.again', form)) {
        $('.again', form).hidden = !moved;
        $('.keep', form).hidden = moved;
      }
    }
    for (const g of $$('.grant', form)) {
      const own = LEVELS.indexOf($('.seg input:checked', g).value);
      const limit = Number(g.dataset.limit);
      setBar($('.slot .reach', g), own, limit);
      $('.held', g).hidden = own <= limit;
    }
    const slug = form.elements.slug;
    if (slug) $('[data-moved]', form).hidden = !slug.dataset.was || slug.value === slug.dataset.was;
  });

if (form) {
  // A save can take 20 seconds with its connection test; a second click must not start another one.
  // The buttons stay enabled: a disabled one would not send its own name. The timer is for a load
  // that the user stopped, after which no pageshow comes.
  const idle = () => form.removeAttribute('aria-busy');
  form.addEventListener('submit', (e) => {
    if (form.matches('[aria-busy]')) {
      e.preventDefault();
      return;
    }
    form.setAttribute('aria-busy', 'true');
    setTimeout(idle, 25_000);
  });
  addEventListener('pageshow', idle);
  form.addEventListener('input', refresh);
  const { address, user, name, slug, id } = form.elements;
  if (user) {
    const follow = () => {
      user.placeholder = address.value;
    };
    address.addEventListener('input', follow);
    follow();
  }
  // On a new account or endpoint the id follows the display name until one is typed.
  const own = form.getAttribute('action').endsWith('/new') && (slug ?? id);
  if (own) {
    let typed = own.value !== '';
    own.addEventListener('input', () => {
      typed = own.value !== '';
    });
    name.addEventListener('input', () => {
      if (!typed) own.value = suggestId(name.value);
    });
  }
  refresh();

  // Leaving with unsaved changes asks first: every link except Cancel, and the language and sign-out buttons.
  let go;
  const ask = (e, then) => {
    if (!form.matches('.is-dirty')) return;
    e.preventDefault();
    go = then;
    $('#leave').showModal();
  };
  on('click', 'a[href]:not([data-discard], [target])', (a, e) => {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) ask(e, () => location.assign(a.href));
  });
  on('submit', '.top form', (f, e) => {
    const by = e.submitter;
    ask(e, () => {
      form.classList.remove('is-dirty');
      f.requestSubmit(by);
    });
  });
  on('click', '[data-leave]', () => {
    $('#leave').close();
    go();
  });
}
