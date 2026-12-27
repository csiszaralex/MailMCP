import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { FORM_TYPE, formFields, isForm, type Fields } from '../http/form-body.js';

const MAX_FORM_BYTES = 64 * 1024;

export const formLimit: MiddlewareHandler = bodyLimit({
  maxSize: MAX_FORM_BYTES,
  onError: (c) => c.text('The request is too large.', 413),
});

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
