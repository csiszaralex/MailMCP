import type { Context } from 'hono';

export type Fields = Readonly<Record<string, string>>;

export const FORM_TYPE = 'application/x-www-form-urlencoded';

/**
 * Every parameter once, or undefined when one is repeated: RFC 6749 3.1 and 3.2 forbid a repeated
 * parameter, and which copy counts would otherwise depend on the parser.
 */
export function uniqueFields(params: URLSearchParams): Fields | undefined {
  const seen = new Map<string, string>();
  for (const [name, value] of params) {
    if (seen.has(name)) return undefined;
    seen.set(name, value);
  }
  // fromEntries defines own properties, so a field named __proto__ stays a plain field.
  return Object.fromEntries(seen);
}

/** The form body's fields, parsed from the raw text so a repeated field is seen. */
export async function formFields(c: Context): Promise<Fields | undefined> {
  return uniqueFields(new URLSearchParams(await c.req.text()));
}

export function isForm(c: Context): boolean {
  return (c.req.header('content-type') ?? '').toLowerCase().startsWith(FORM_TYPE);
}
