import * as v from "valibot";

export const boundedText = (limit: number) =>
  v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1),
    v.maxLength(limit),
    v.regex(/^[^\u0000-\u001f\u007f]+$/u),
  );
export const country = v.pipe(v.string(), v.regex(/^[A-Z]{2}$/u));
export const region = v.pipe(v.string(), v.regex(/^[A-Z0-9-]{1,12}$/u));

export const courseBillingSchema = v.strictObject({
  name: boundedText(160),
  line1: boundedText(200),
  city: boundedText(100),
  region,
  postalCode: boundedText(20),
  country,
});
