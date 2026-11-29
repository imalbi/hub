import { z } from 'zod';

/** Module-owned opaque keys, never persisted URLs or inferred dates. */
export const recordRefSchema = z.strictObject({
  source: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z][a-z0-9-]*$/),
  id: z
    .string()
    .trim()
    .min(1)
    .max(300)
    // Control characters cannot form safe opaque record keys.
    // oxlint-disable-next-line no-control-regex
    .regex(/^[^\x00-\x1f\x7f]+$/),
});
export const recordAboutSchema = recordRefSchema.extend({ title: z.string().trim().min(1).max(200) });
export type RecordRef = z.infer<typeof recordRefSchema>;
export type RecordAbout = z.infer<typeof recordAboutSchema>;
