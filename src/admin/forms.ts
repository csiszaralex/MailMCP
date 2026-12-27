import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { FORM_TYPE, formFields, isForm, type Fields } from '../http/form-body.js';

const MAX_FORM_BYTES = 64 * 1024;
/** One filter of the greatest size takes up to 180 KB as a form sends it, and a refusal loses it. */
const MAX_FILTER_FORM_BYTES = 1024 * 1024;
/** The forms that carry filters, by the start of their paths. */
const FILTER_FORMS = /^\/(accounts|endpoints|filter)\//;

const limitTo = (maxSize: number): MiddlewareHandler =>
  bodyLimit({ maxSize, onError: (c) => c.text('The request is too large.', 413) });
const usual = limitTo(MAX_FORM_BYTES);
const withFilters = limitTo(MAX_FILTER_FORM_BYTES);

export const formLimit: MiddlewareHandler = (c, next) =>
  (FILTER_FORMS.test(c.req.path) ? withFilters : usual)(c, next);

/** Puts the fields of every POST into c.var.form, each field at most once; {} for a GET. */
export const formParser: MiddlewareHandler<{ Variables: { form: Fields } }> = async (c, next) => {
  if (c.req.method === 'POST') {
    if (!isForm(c)) return c.text(`The body must be ${FORM_TYPE}.`, 415);
    const form = await formFields(c);
    if (form === undefined) return c.text('A form field is repeated.', 400);
    c.set('form', form);
  } else {
    c.set('form', {});
  }
  await next();
  return undefined;
};

/**
 * A path of this server to redirect to, or '/' for anything that could lead elsewhere. The answer
 * comes from the parsed URL, because a browser drops tabs and line breaks, takes a backslash for a
 * slash and resolves dots: '/.//host' is on this origin, but its path '//host' is not.
 */
export function localPath(text: string | undefined, origin: string): string {
  if (!text?.startsWith('/') || !URL.canParse(text, origin)) return '/';
  const url = new URL(text, origin);
  if (url.origin !== origin || url.pathname.startsWith('//')) return '/';
  return `${url.pathname}${url.search}`;
}
