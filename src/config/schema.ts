import * as z from 'zod';
import { DISPLAY_NAME_MAX_CHARS, NAME_MAX_CHARS, NAME_PATTERN } from './names.js';

/** From the lowest to the highest. */
export const ACCESS_LEVELS = ['read', 'draft', 'send'] as const;

/** Longest account description (D52). */
export const DESCRIPTION_MAX_CHARS = 200;

/** No control character and no Unicode line or paragraph separator. */
const ONE_LINE = /^[^\p{Cc}\u2028\u2029]*$/u;

/** Where a mail server listens. */
export const serverAddressSchema = z.strictObject({
  host: z
    .string()
    .min(1)
    .regex(/^[^\s\p{Cc}]*$/u, 'host must not contain spaces or control characters'),
  port: z.int().min(1).max(65535),
});

/** Custom folder names (D58). */
export const mailboxOverridesSchema = z
  .strictObject({
    drafts: z.string().min(1),
    sent: z.string().min(1),
    trash: z.string().min(1),
    junk: z.string().min(1),
    all: z.string().min(1),
    archive: z.string().min(1),
  })
  .partial();

/** A display name goes into the server title and instructions, so it is one line (D54, D63). */
export const displayNameSchema = z
  .string()
  .min(1)
  .max(DISPLAY_NAME_MAX_CHARS)
  .regex(ONE_LINE, 'name must be one line without control characters');

/** The fields both provider types have. Registry checks an account from the admin with them too. */
export const commonFields = {
  id: z
    .string()
    .regex(
      NAME_PATTERN,
      `id must be 1-${String(NAME_MAX_CHARS)} lowercase letters, digits or inner dashes`,
    ),
  address: z.email(),
  // It goes into the IMAP and SMTP login.
  username: z
    .string()
    .min(1)
    .regex(ONE_LINE, 'username must be one line without control characters')
    .optional(),
  level: z.enum(ACCESS_LEVELS),
  signature: z.string().optional(),
  // D52: what the account is for, in the owner's words; the model reads it in every tool that takes
  // an account, so one line.
  description: z
    .string()
    .min(1)
    .max(DESCRIPTION_MAX_CHARS)
    .regex(ONE_LINE, 'description must be one line without control characters')
    .optional(),
  mailboxes: mailboxOverridesSchema.optional(),
};

const gmailAccountSchema = z.strictObject({ ...commonFields, provider: z.literal('gmail') });

const imapAccountSchema = z.strictObject({
  ...commonFields,
  provider: z.literal('imap'),
  imap: serverAddressSchema,
  smtp: serverAddressSchema,
});

export const configFileSchema = z.strictObject({
  /** No longer used; accepted so that existing files still load (D58). */
  owner: z.string().optional(),
  accounts: z
    .array(z.discriminatedUnion('provider', [gmailAccountSchema, imapAccountSchema]))
    .min(1),
});

export type ConfigFile = z.infer<typeof configFileSchema>;
type AccountEntry = ConfigFile['accounts'][number];
export type AccessLevel = AccountEntry['level'];
export type MailboxOverrides = NonNullable<AccountEntry['mailboxes']>;
