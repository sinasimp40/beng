export type ProductSearchValues = {
  name: string;
  category?: string | null;
};

function searchFieldScore(value: string, query: string): number | null {
  const normalizedValue = value.toLocaleLowerCase();
  const index = normalizedValue.indexOf(query);
  if (index < 0) return null;

  const startsWord = index === 0 || /[\s\p{P}]/u.test(normalizedValue[index - 1]);
  return index + (startsWord ? 0 : 0.5);
}

export function productSearchScore(product: ProductSearchValues, searchQuery: string): number | null {
  const query = searchQuery.trim().toLocaleLowerCase();
  if (!query) return 0;

  const nameScore = searchFieldScore(product.name, query);
  if (nameScore !== null) return nameScore;

  const categoryScore = searchFieldScore(product.category || "", query);
  return categoryScore === null ? null : 10_000 + categoryScore;
}

export function matchesProductSearch(product: ProductSearchValues, searchQuery: string): boolean {
  return productSearchScore(product, searchQuery) !== null;
}
