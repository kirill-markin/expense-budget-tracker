export type FilterMultiSelectOption = Readonly<{
  value: string;
  label: string;
  searchCode?: string;
}>;

export const createFilterOptionMatcher = (
  search: string,
  locale: string,
): ((option: FilterMultiSelectOption) => boolean) => {
  const textQuery = search.toLocaleLowerCase(locale);
  const codeQuery = search.toLowerCase();

  return (option) => option.label.toLocaleLowerCase(locale).includes(textQuery)
    || option.value.toLocaleLowerCase(locale).includes(textQuery)
    || option.searchCode?.toLowerCase().includes(codeQuery) === true;
};
