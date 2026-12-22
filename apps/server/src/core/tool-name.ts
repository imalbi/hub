import { z } from 'zod';

// Apart from module-tools.ts: module.ts reaches the browser through module pages, where node:fs does not exist.
/** Plain program name: no path separators, whitespace, leading dot/dash, or shell characters. */
export const toolNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/);
