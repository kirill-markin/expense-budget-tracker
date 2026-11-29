export const serializeFilterValues = (
  values: ReadonlyArray<string> | null,
): string => JSON.stringify(values);
