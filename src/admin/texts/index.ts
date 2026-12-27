import { en } from './en.js';
import { hu } from './hu.js';

export type Language = 'hu' | 'en';

/** The Hungarian dictionary gives the shape; a test holds the two to the same keys. */
export type Texts = typeof hu;

export const texts: Readonly<Record<Language, Texts>> = { hu, en };

/** From the value of the language cookie. Hungarian whatever the browser asks for (D72). */
export function languageFrom(cookie: string | undefined): Language {
  return cookie === 'en' ? 'en' : 'hu';
}
