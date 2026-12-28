// The lines of the filter editors (D115). They only edit: whether a filter is good, what it says and what is wrong with it
// comes from the server (/filter/preview), which checks everything again on a save.
// Values and label names are not trusted: they are only set as value or textContent, never as HTML.
//
// The hidden field is what a save sends. It keeps what the server wrote there until a line differs from how the page was
// made, so an error in here, or a preview that does not answer, can never remove or replace a filter.

const $ = (s, r) => r.querySelector(s);
const $$ = (s, r) => [...r.querySelectorAll(s)];
/** Typing pauses this long before the server is asked. */
const PAUSE_MS = 250;

let serial = 0;
const parts = (id) => document.getElementById(`new-${id}`);

/** A copy of a template, with ids and radio groups of its own. */
function copy(id) {
  const el = parts(id).content.firstElementChild.cloneNode(true);
  for (const seg of $$('.seg', el)) {
    const name = `line-${serial++}`;
    for (const input of $$('input', seg)) {
      input.name = name;
      // Of no form, so that a save does not send it.
      input.setAttribute('form', 'no-form');
    }
  }
  return el;
}

const show = (el, text) => {
  el.hidden = !text;
  $('span', el).textContent = text ?? '';
};
const valueOf = (line) => $('[data-value]', line);
/** What a note is about: a line without a value has its buttons, and one without a field only that. */
const controlOf = (line) => valueOf(line) ?? $('.seg', line) ?? $('[data-field]', line);
const relationOf = (line) => $('[data-relation]', line) ?? $('.seg input:checked', line);
const isGroup = (el) => 'group' in el.dataset;
const itemsOf = (group) => [...$(':scope > .items', group).children];
const joinOf = (group) => $(':scope > .joiner input:checked', group).value;
const setJoin = (group, op) => {
  $(`:scope > .joiner input[value="${op}"]`, group).checked = true;
};

function readLine(line) {
  const field = $('[data-field]', line).value;
  if (field === 'none') return { field };
  const rel = relationOf(line).value;
  if (field === 'attach') return { field, rel };
  const { value } = valueOf(line);
  return field === 'date' ? { field, rel, days: value } : { field, rel, value };
}
const readGroup = (group) => ({
  op: joinOf(group),
  items: itemsOf(group).map((el) => (isGroup(el) ? readGroup(el) : readLine(el))),
});

function start(box, form, changed) {
  const { account, value: rendered } = box.dataset;
  const input = $('input[type="hidden"]', box);
  const details = $('details', box);
  const half = (name) => $(`[data-half="${name}"]`, box);
  const rootOf = (name) => $(':scope > .group', half(name));
  /** Undefined until they are asked for, null if there are none. */
  let labels;
  let notes = JSON.parse(box.dataset.notes);
  /** The last change, so that an answer about an older one does not count. */
  let turn = 0;

  const kind = () => form.elements.kind?.value ?? box.dataset.kind;
  /** The labels are those of the saved account, so another kind of server has none yet. */
  const namesNow = () => (kind() === box.dataset.kind ? labels : null);

  // Lines

  /** A name that has to fit whole is chosen from the list, if there is one. */
  function fitControl(line) {
    if (!$('[data-relation] option[data-list]', line)) return;
    const old = valueOf(line);
    const names = namesNow();
    const whole = 'list' in $('[data-relation]', line).selectedOptions[0].dataset;
    $('[data-no-list]', line).hidden = !(whole && names === null);
    const pick = whole && Array.isArray(names);
    if (!pick && old.tagName === 'INPUT') return;
    // Not under the hands of the user; focusout calls it again.
    if (old === document.activeElement) return;
    let next;
    if (pick) {
      const { value } = old;
      next = document.createElement('select');
      next.dataset.value = '';
      const add = (name, text) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = text;
        next.append(option);
        return option;
      };
      add('', parts('group').dataset.pick);
      if (value !== '' && !names.includes(value)) add(value, value).dataset.own = '';
      for (const name of names) add(name, name);
      next.value = value;
    } else {
      next = valueOf(copy('label'));
      next.value = old.value;
    }
    for (const name of ['aria-label', 'aria-describedby', 'aria-invalid']) {
      if (old.hasAttribute(name)) next.setAttribute(name, old.getAttribute(name));
    }
    old.replaceWith(next);
  }

  function newLine(field, { rel, value } = {}) {
    const line = copy(field);
    const name = $('[data-field] option[value="label"]', line);
    name.textContent = name.dataset[kind()];
    const id = `line-${serial++}`;
    const said = ['data-error', 'data-warning', 'data-no-list'].map((what, i) => {
      const el = $(`[${what}]`, line);
      el.id = `${id}-${i}`;
      return el.id;
    });
    controlOf(line).setAttribute('aria-describedby', said.join(' '));
    if (rel !== undefined) {
      if (field === 'attach') $(`.seg input[value="${rel}"]`, line).checked = true;
      else $('[data-relation]', line).value = rel;
    }
    if (value !== undefined && valueOf(line)) valueOf(line).value = value;
    fitControl(line);
    return line;
  }

  function newGroup({ op, items }, isRoot) {
    const group = copy('group');
    group.classList.toggle('root', isRoot);
    $(isRoot ? ':scope > .adds > [data-remove]' : '[data-add="group"]', group).remove();
    setJoin(group, op);
    $('.items', group).append(
      ...items.map((item) =>
        'items' in item
          ? newGroup(item, false)
          : newLine(item.field, { rel: item.rel, value: item.value ?? item.days }),
      ),
    );
    return group;
  }

  /** Every line with its place, as the server names it. */
  const places = () =>
    ['show', 'hide'].flatMap((name) =>
      itemsOf(rootOf(name)).flatMap((el, i) =>
        isGroup(el)
          ? itemsOf(el).map((line, k) => [`${name}-${i}-${k}`, line])
          : [[`${name}-${i}`, el]],
      ),
    );
  const read = () => ({ show: readGroup(rootOf('show')), hide: readGroup(rootOf('hide')) });
  const count = (within) => $$('[data-cond]', within).length;

  const rule = JSON.parse(box.dataset.rule);
  for (const name of ['show', 'hide']) $('h4', half(name)).after(newGroup(rule[name], true));
  const before = JSON.stringify(read());
  const wasEmpty = count(box) === 0;
  /** Without a line there is nothing typed: an unreadable filter stays as it is, too. */
  const isEdited = () => JSON.stringify(read()) !== before && !(wasEmpty && count(box) === 0);

  // What the page says about them

  function showNotes() {
    let warnsLine = false;
    for (const [at, line] of places()) {
      // A line that was just added is not wrong yet.
      const error = 'left' in line.dataset ? notes.errors[at] : undefined;
      const warning = notes.warnings[at];
      warnsLine ||= Boolean(warning);
      show($('[data-error]', line), error);
      show($('[data-warning]', line), warning);
      const control = controlOf(line);
      if (error) control.setAttribute('aria-invalid', 'true');
      else control.removeAttribute('aria-invalid');
      const own = $('option[data-own]', line);
      if (own) {
        own.textContent = warning ? `${parts('group').dataset.missing}: ${own.value}` : own.value;
      }
    }
    for (const name of ['show', 'hide']) {
      show($('[data-half-error]', half(name)), notes.errors[name]);
      show($('[data-half-warning]', half(name)), notes.warnings[name]);
    }
    show($('[data-warns]', box), [...new Set(Object.values(notes.warnings))].join(' '));
    // Nothing is said about an unreadable filter: "every mail is visible" would be wrong.
    const isSilent = 'unreadable' in box.dataset && count(box) === 0;
    $('.sentence', box).hidden = isSilent;
    const sentence = $('[data-sentence]', box);
    if (sentence.textContent !== notes.sentence) sentence.textContent = notes.sentence;
    $('.says', box).textContent = count(box) === 0 ? '' : notes.sentence;
    // It is about the saved filter, and "ready" does not fit one with a missing label.
    const state = $('[data-state]', box);
    if (state) state.hidden = isEdited() || warnsLine;
  }

  function askServer(pause) {
    const mine = ++turn;
    setTimeout(async () => {
      if (mine !== turn) return;
      const body = new URLSearchParams({ filter: JSON.stringify(read()), account, kind: kind() });
      let answer;
      try {
        const response = await fetch('/filter/preview', { method: 'POST', body });
        // Signed out meanwhile, it is the sign-in page.
        if (!response.ok || response.redirected) throw new Error('no preview');
        answer = await response.json();
      } catch {
        answer = { sentence: parts('group').dataset.noPreview, errors: {}, warnings: {} };
      }
      if (mine !== turn) return;
      notes = answer;
      showNotes();
    }, pause);
  }

  /** After every change of the lines, at once: a save may come before the preview. */
  function update(pause = 0) {
    const isEmpty = count(box) === 0;
    if (!isEdited()) input.value = rendered;
    else input.value = isEmpty ? '' : JSON.stringify(read());
    box.toggleAttribute('data-filtered', !isEmpty || 'unreadable' in box.dataset);
    layOut();
    askServer(pause);
    changed();
  }

  function layOut() {
    for (const group of $$('.group', box)) {
      group.classList.toggle('many', itemsOf(group).length > 1);
    }
    const most = Number(parts('group').dataset.most);
    for (const name of ['show', 'hide']) {
      const used = count(half(name));
      for (const add of $$('[data-add]', half(name))) {
        add.disabled = used + (add.dataset.add === 'group' ? 2 : 1) > most;
      }
    }
    // Offered while it can simply be added: next to "or", and when no line hides new mail yet.
    const root = rootOf('hide');
    const lines = itemsOf(root);
    $('[data-preset]', box).hidden =
      (joinOf(root) === 'and' && lines.length > 1) ||
      count(root) >= most ||
      lines.some((el) => !isGroup(el) && readLine(el).rel === 'newer');
  }

  /** The names or the kind of the server changed. */
  function relabel() {
    for (const option of $$('[data-field] option[value="label"]', box)) {
      option.textContent = option.dataset[kind()];
    }
    for (const el of $$('[data-only]', box)) el.hidden = el.dataset.only !== kind();
    for (const [, line] of places()) fitControl(line);
    if (count(box) > 0) askServer(0);
  }

  async function loadLabels() {
    if (labels !== undefined) return;
    labels = null;
    if (account !== '') {
      // While they are on their way nothing says that there is no list.
      labels = false;
      try {
        const response = await fetch(`/accounts/${encodeURIComponent(account)}/labels`);
        const answer = response.ok && !response.redirected ? await response.json() : {};
        labels = answer.labels ?? null;
      } catch {
        labels = null;
      }
    }
    relabel();
  }

  // Events

  box.addEventListener('input', ({ target }) => {
    const line = target.closest('[data-cond]');
    if (target.matches('[data-field]')) {
      const value = valueOf(line);
      const isText = value && !value.closest('.days') && target.value !== 'date';
      const next = newLine(target.value, isText ? { value: value.value } : {});
      line.replaceWith(next);
      $('[data-field]', next).focus();
    } else if (target.matches('[data-relation]')) fitControl(line);
    update(target.matches('input[data-value]') ? PAUSE_MS : 0);
  });
  box.addEventListener('focusout', ({ target }) => {
    const line = target.closest('[data-cond]');
    const isUnset = line && readLine(line).field === 'none';
    if (!line || !(isUnset || target.matches('[data-value]'))) return;
    line.dataset.left = '';
    // After the focus has moved, because it may replace the control.
    setTimeout(() => {
      fitControl(line);
      showNotes();
    });
  });
  box.addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    if (!button) return;
    const { add, remove, preset, rewrite } = button.dataset;
    if (rewrite !== undefined) {
      details.hidden = false;
      details.open = true;
      button.hidden = true;
      $('[data-add]', details).focus();
    } else if (add !== undefined) {
      const group = button.closest('[data-group]');
      let added = newLine('none');
      if (add === 'group') {
        // The other join, because with the same one the group would change nothing.
        added = newGroup({ op: joinOf(group) === 'and' ? 'or' : 'and', items: [] }, false);
        $('.items', added).append(newLine('none'), newLine('none'));
      }
      $(':scope > .items', group).append(added);
      update();
      $('[data-field]', added).focus();
    } else if (remove !== undefined) {
      const gone = button.closest('[data-cond]') ?? button.closest('[data-group]');
      let around = gone.parentElement.closest('[data-group]');
      gone.remove();
      if (!around.matches('.root') && count(around) === 0) {
        const root = around.parentElement.closest('[data-group]');
        around.remove();
        around = root;
      }
      update();
      $(':scope > .adds [data-add]', around).focus();
    } else if (preset !== undefined) {
      const root = rootOf('hide');
      setJoin(root, 'or');
      const line = newLine('date', { rel: 'newer' });
      $(':scope > .items', root).append(line);
      update();
      valueOf(line).focus();
    }
  });
  details.addEventListener('toggle', () => {
    if (details.open) loadLabels();
  });
  form.addEventListener('input', ({ target }) => {
    if (target.name === 'kind') relabel();
  });

  // A browser that restores a page may have put another value into it.
  input.value = rendered;
  for (const [, line] of places()) line.dataset.left = '';
  layOut();
  showNotes();
  // Only then can the owner see that a label is gone. Opening the editor asks for them too.
  if (details.open || places().some(([, line]) => readLine(line).field === 'label')) loadLabels();
  return () => (isEdited() ? [box] : []);
}

/** `changed` is called after every change, but not while this runs. */
export function startFilters(form, changed) {
  const boxes = $$('[data-filter]', form).map((box) => start(box, form, changed));
  return { edited: () => boxes.flatMap((edited) => edited()) };
}
