export const TRANSLATION_FIELDS_PER_REQUEST = 40;

export function partitionTranslationFields<T>(fields: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < fields.length; i += TRANSLATION_FIELDS_PER_REQUEST) {
    batches.push(fields.slice(i, i + TRANSLATION_FIELDS_PER_REQUEST));
  }
  return batches;
}
