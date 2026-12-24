import { z } from 'zod';

/** What staff type to sign in. Capital letters do not matter. */
export const zLoginId = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,29}$/, 'Use 3 to 30 letters or digits for the login ID, with no spaces');
