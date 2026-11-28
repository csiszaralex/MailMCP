import { z } from 'zod';

/**
 * The IPC messages between measure-attachment-memory.ts (the parent) and the measured server
 * process, attachment-memory-server.ts (the child).
 */

/** process.memoryUsage() fields, in bytes. */
const memorySchema = z.object({
  rss: z.number(),
  heapTotal: z.number(),
  heapUsed: z.number(),
  external: z.number(),
  arrayBuffers: z.number(),
});
export type Memory = z.infer<typeof memorySchema>;

export const readySchema = z.object({
  type: z.literal('ready'),
  port: z.number(),
  token: z.string(),
});
export type Ready = z.infer<typeof readySchema>;

export const reportSchema = z.object({
  type: z.literal('report'),
  /** process.memoryUsage() when the report was made. */
  current: memorySchema,
  /** The field-wise maximum of the samples since the last 'baseline'. */
  sampledMax: memorySchema,
  /** process.resourceUsage().maxRSS: the peak resident set of the whole process life, in KiB. */
  maxRssKiB: z.number(),
});
export type Report = z.infer<typeof reportSchema>;

/**
 * What the parent sends. 'baseline' runs a full GC (the child runs with --expose-gc), restarts the
 * sampled maxima and reports; 'report' reports without a GC; 'exit' closes the IMAP pool and exits.
 */
export type Command = 'baseline' | 'report' | 'exit';

/** argv of the child after the script path: the GreenMail IMAP host and port, and its SMTP port. */
export type ServerArgs = [host: string, imapPort: string, smtpPort: string];

/** How often the child samples process.memoryUsage(). */
export const SAMPLE_INTERVAL_MS = 20;
