import * as z from 'zod';
import { NAME_MAX_CHARS, NAME_PATTERN } from './names.js';

/** From the lowest to the highest. */
export const ACCESS_LEVELS = ['read', 'draft', 'send'] as const;

/** Longest account description (D52). */
export const DESCRIPTION_MAX_CHARS = 200;

const endpointSchema = z.strictObject({
  host: z.string().min(1),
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

const commonFields = {
  id: z
    .string()
    .regex(
      NAME_PATTERN,
      `id must be 1-${String(NAME_MAX_CHARS)} lowercase letters, digits or inner dashes`,
    ),
  address: z.email(),
  username: z.string().min(1).optional(),
  level: z.enum(ACCESS_LEVELS),
  signature: z.string().optional(),
  // D52: what the account is for, in the owner's words; the model reads it in every tool that takes
  // an account, so one line.
  description: z
    .string()
    .min(1)
    .max(DESCRIPTION_MAX_CHARS)
    .regex(/^[^\r\n]+$/, 'description must be one line')
    .optional(),
  mailboxes: mailboxOverridesSchema.optional(),
};

const gmailAccountSchema = z.strictObject({ ...commonFields, provider: z.literal('gmail') });

const imapAccountSchema = z.strictObject({
  ...commonFields,
  provider: z.literal('imap'),
  imap: endpointSchema,
  smtp: endpointSchema,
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
