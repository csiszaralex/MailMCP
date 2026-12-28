import type { IndexState } from '../../filter/index-builder.js';
import { missingNames } from '../../filter/labels.js';
import { isEmptyRule, labelConditions, MAX_CONDITIONS } from '../../filter/rule.js';
import type { SeenNames } from '../../filter/seen-labels.js';
import { html, type SafeHtml } from '../../html.js';
import type { StoredFilter } from '../../store/config-store.js';
import {
  filterNotes,
  isEmptyDraft,
  KEEP,
  NO_FILTER,
  readFilter,
  sentenceOf,
  type FilterDraft,
} from '../filter-form.js';
import type { Texts } from '../texts/index.js';
import { icon } from './layout.js';
import { fieldError, segments } from './parts.js';

/** The filter editor (D115, D116). static/filter.js builds its lines from filterParts. */

export interface FilterEditor {
  /** The form field, and the id a link from the overview leads to. */
  name: string;
  /** The field as it was sent, or KEEP. */
  typed: string;
  /** What is saved now. */
  stored: StoredFilter | null;
  gmail: boolean;
  /** The key of the stored account whose labels can be listed; '' for a new one. */
  account: string;
  /** Of the stored filter; undefined if there is none that can be read. */
  state: IndexState | undefined;
  /** Who sees the drafts, which differs between the account and the endpoint. */
  drafts: string;
}

/** Whether the text of a stored filter is there but cannot be read (D110). */
export const isUnreadable = (stored: StoredFilter | null | undefined): boolean =>
  stored?.rule === null;

/** The saved filter in a sentence; undefined if there is none. */
export function storedSentence(
  t: Texts,
  gmail: boolean,
  stored: StoredFilter | null | undefined,
): string | undefined {
  if (stored === null || stored === undefined) return undefined;
  if (stored.rule === null) return t.filterUnreadable;
  return isEmptyRule(stored.rule) ? undefined : sentenceOf(t, gmail, stored.rule);
}

/**
 * Why nothing can be seen through a stored filter; undefined if that is not known. `seen` is
 * undefined until the mail server was asked.
 */
export function filterFault(
  t: Texts,
  gmail: boolean,
  stored: StoredFilter | null | undefined,
  seen: SeenNames | undefined,
): string | undefined {
  if (stored === null || stored === undefined) return undefined;
  if (stored.rule === null) return t.filterUnreadable;
  if (seen === undefined || labelConditions(stored.rule).length === 0) return undefined;
  if (seen === null) return t.filterNeedsGmail;
  const isGone = missingNames(stored.rule, seen).length > 0;
  return isGone ? t.gone(t.words.noun[gmail ? 'gmail' : 'server']) : undefined;
}

export function filterEditor(t: Texts, editor: FilterEditor): SafeHtml {
  const { name, stored, gmail, account, state } = editor;
  const read = readFilter(editor.typed);
  const isTyped = read.kind === 'typed';
  const draft: FilterDraft = isTyped ? read.draft : (stored?.rule ?? NO_FILTER);
  const unreadable = !isTyped && isUnreadable(stored);
  const isSet = unreadable || !isEmptyDraft(draft);
  const notes = filterNotes(t, gmail, draft, null);
  const isWrong = read.kind === 'damaged' || (isTyped && Object.keys(notes.errors).length > 0);
  // What was damaged is not sent again: the page says so, and shows what is saved.
  const value = isTyped ? editor.typed : KEEP;
  // autocomplete: a browser must not put back an old value that the lines do not show.
  return html`<div
    class="filterbox"
    data-filter="${name}"
    data-account="${account}"
    data-kind="${gmail ? 'gmail' : 'server'}"
    data-value="${value}"
    data-rule="${JSON.stringify(draft)}"
    data-notes="${JSON.stringify(notes)}"
    ${isSet && html`data-filtered`}
    ${isWrong && html`data-wrong`}
    ${unreadable && html`data-unreadable`}
  >
    <input type="hidden" name="${name}" value="${value}" autocomplete="off" />
    ${
      unreadable &&
      html`<p class="bad">${icon('warn')}<span>${t.filterUnreadable}</span></p>
        <button type="button" class="btn small" data-rewrite>${t.filterRewrite}</button>
        <noscript><p class="hint">${t.filterNoJs}</p></noscript>`
    }
    <details class="filter" id="${name}" ${isWrong && html`open`} ${unreadable && html`hidden`}>
      <summary>
        <span class="btn small"
          >${icon('funnel')}<span class="to-add">${t.filterAdd}</span
          ><span class="to-edit">${t.filterEdit}</span></span
        ><span class="says">${isSet && notes.sentence}</span
        ><span class="caution" data-warns hidden>${icon('warn')}<span></span></span>
      </summary>
      <div class="filterform">
        <noscript><p>${t.filterNoJs}</p></noscript>
        <div class="builder">
          ${half(t, 'show')}${half(t, 'hide')}
          <div class="sentence">
            <h4>${t.summary}</h4>
            <p aria-live="polite" data-sentence>${notes.sentence}</p>
          </div>
          <ul class="hint rules">
            <li>${t.filterAiReads}</li>
            <li>${t.filterStar}</li>
            <li>${t.filterValues}</li>
            <li>${t.filterAddress}</li>
            <li data-only="gmail" ${!gmail && html`hidden`}>${t.filterImap}</li>
            <li>${editor.drafts}</li>
          </ul>
        </div>
      </div>
    </details>
    ${read.kind === 'damaged' && fieldError(name, t.eBroken)}
    ${!isTyped && state !== undefined && stateLine(t, state)}
  </div>`;
}

function half(t: Texts, name: 'show' | 'hide'): SafeHtml {
  return html`<div class="half" data-half="${name}" role="group" aria-label="${t[name]}">
    <h4>${t[name]}</h4>
    <p class="caution" data-half-warning role="status" hidden>${icon('warn')}<span></span></p>
    <p class="error" data-half-error role="status" hidden>${icon('warn')}<span></span></p>
    ${
      name === 'hide' &&
      html`<button type="button" class="btn small preset" data-preset>${t.preset}</button>`
    }
  </div>`;
}

function stateLine(t: Texts, state: IndexState): SafeHtml {
  switch (state.kind) {
    case 'ready':
      return html`<p class="good" data-state>${icon('check')}<span>${t.filterReady}</span></p>`;
    case 'preparing':
      return html`<p class="hint" data-state>${t.filterPreparing(state.percent)}</p>`;
    case 'failed':
      return html`<p class="bad" data-state>${icon('warn')}<span>${t.filterFailed}</span></p>`;
  }
}

const FIELDS = ['from', 'to', 'subject', 'label', 'attach', 'date'] as const;
type Field = (typeof FIELDS)[number];
/** A new line starts without a field: a preselected one is easily saved by mistake. */
const LINES = ['none', ...FIELDS] as const;
const TEXT_RELS = ['has', 'hasnot', 'is', 'isnot'] as const;
const RELS = {
  from: TEXT_RELS,
  to: TEXT_RELS,
  subject: TEXT_RELS,
  label: TEXT_RELS,
  attach: ['yes', 'no'],
  date: ['older', 'newer'],
} as const satisfies Record<Field, readonly (keyof Texts['rels'])[]>;

/** The lines and the group that filter.js copies, and its texts. Once on a page, outside the form. */
export function filterParts(t: Texts): SafeHtml {
  return html`<template
      id="new-group"
      data-most="${MAX_CONDITIONS}"
      data-pick="${t.pickLabel}"
      data-missing="${t.missingName}"
      data-no-preview="${t.filterNoPreview}"
    >
      <div class="group" data-group>
        <div class="joiner">
          ${segments('join', {
            options: [
              ['and', t.words.and],
              ['or', t.words.or],
            ],
            chosen: 'and',
            label: t.joinAria,
          })}
        </div>
        <div class="items"></div>
        <div class="adds">
          <button
            type="button"
            class="btn small"
            data-add="condition"
            aria-label="${t.addConditionAria}"
          >
            ${icon('plus')}${t.addCondition}</button
          ><button type="button" class="btn small" data-add="group" aria-label="${t.addGroupAria}">
            ${icon('plus')}${t.addGroup}</button
          ><button type="button" class="btn small" data-remove>${icon('x')}${t.removeGroup}</button>
        </div>
      </div>
    </template>
    ${LINES.map((field) => html`<template id="new-${field}">${line(t, field)}</template>`)}`;
}

function relationInput(t: Texts, field: Field): SafeHtml {
  // A name is mostly chosen whole from the list; elsewhere a part is the usual.
  const chosen = field === 'label' ? 'is' : RELS[field][0];
  return field === 'attach'
    ? segments('relation', {
        options: RELS.attach.map((rel) => [rel, t.rels[rel]]),
        chosen,
        label: t.relAria,
      })
    : html`<select data-relation aria-label="${t.relAria}">
        ${RELS[field].map(
          (rel) =>
            html`<option
              value="${rel}"
              ${rel === chosen && html`selected`}
              ${field === 'label' && (rel === 'is' || rel === 'isnot') && html`data-list`}
            >
              ${t.rels[rel]}
            </option>`,
        )}
      </select>`;
}

function line(t: Texts, field: (typeof LINES)[number]): SafeHtml {
  return html`<div class="cond" data-cond>
    <select data-field aria-label="${t.fieldAria}">
      ${field === 'none' && html`<option value="none" selected>${t.pickField}</option>`}${FIELDS.map(
        (one) =>
          html`<option
            value="${one}"
            ${one === field && html`selected`}
            ${one === 'label' && html`data-gmail="${t.labelName.gmail}" data-server="${t.labelName.server}"`}
          >
            ${one === 'label' ? t.labelName.gmail : t.fields[one]}
          </option>`,
      )}</select
    >${field !== 'none' && html`${relationInput(t, field)}${valueInput(t, field)}`}<button
      type="button"
      class="btn icononly small remove"
      data-remove
      aria-label="${t.removeCondition}"
      title="${t.removeCondition}"
    >
      ${icon('x')}
    </button>
    <p class="error" data-error hidden>${icon('warn')}<span></span></p>
    <p class="caution" data-warning hidden>${icon('warn')}<span></span></p>
    <p class="hint" data-no-list hidden>${t.noList}</p>
  </div>`;
}

/** No maxlength: a browser would cut a pasted list of addresses short without a word. */
function valueInput(t: Texts, field: Field): SafeHtml | false {
  if (field === 'attach') return false;
  if (field === 'date') {
    return html`<span class="days"
      ><input
        data-value
        value="7"
        aria-label="${t.daysAria}"
        inputmode="numeric"
        autocomplete="off"
      />${t.days}</span
    >`;
  }
  return html`<input
    data-value
    aria-label="${t.valueAria}"
    placeholder="${t.placeholders[field]}"
    autocomplete="off"
    spellcheck="false"
  />`;
}

export interface FilterMark {
  /** One of the filters that count there lets nothing be seen. */
  isBroken: boolean;
  /** The page that has the filter. */
  href: string;
  /** Each a filter that counts there, in words; no mark if there is none. */
  says: readonly string[];
}

/** The icon of the overview, with the filter in words. */
export function filterMark({ isBroken, href, says }: FilterMark): SafeHtml | false {
  if (says.length === 0) return false;
  const text = says.join(' ');
  return html`<a class="filtered ${isBroken && 'warned'}" href="${href}" title="${text}"
    >${icon(isBroken ? 'warn' : 'funnel')}<span class="sr">${text}</span></a
  >`;
}
