import { z } from 'zod';

// HTML forms send every value as a string, so numbers and booleans are converted here.
export const num = (min = 0, max = 1e9) => z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number().min(min).max(max));
export const int = (min = 0, max = 1e9) => num(min, max).refine(Number.isInteger, 'Must be a whole number');
export const bool = z.preprocess((v) => (['on', 'true'].includes(v) ? true : ['off', 'false'].includes(v) ? false : v), z.boolean());
export const str = (max = 200) => z.string().trim().min(1, 'Required').max(max);
export const opt = (schema) => schema.nullish();
export const date = z.iso.date('Use YYYY-MM-DD');
export const dateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/, 'Use YYYY-MM-DDTHH:mm');
export const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address'));
export const oneOf = (...v) => z.enum(v);
export const password = z.string().max(72, 'At most 72 characters')
  .min(8, 'At least 8 characters').regex(/[A-Z]/, 'Needs an uppercase letter')
  .regex(/\d/, 'Needs a number').regex(/[^A-Za-z0-9]/, 'Needs a special character');

/** Empty inputs: left out when creating (database defaults apply), cleared (null) when updating. */
export function parse(schema, body, { updating = false } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(body ?? {})) {
    const empty = v === '' || v === null;
    if (empty && !updating) continue;
    clean[k] = empty ? null : v;
  }
  return (updating ? schema.partial() : schema).parse(clean);
}
export { z };
