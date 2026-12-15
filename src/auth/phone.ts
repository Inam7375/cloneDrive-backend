import { z } from 'zod';

// Accepts 03XXXXXXXXX, 923XXXXXXXXX or +923XXXXXXXXX (spaces/dashes allowed); always stored as +923XXXXXXXXX.
export const pkMobile = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .pipe(
    z
      .string()
      .regex(/^(?:\+92|92|0)3\d{9}$/, 'must be a Pakistani mobile number'),
  )
  .transform((v) => `+92${v.slice(-10)}`);
