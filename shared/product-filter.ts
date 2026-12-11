export type AdminProductFilterValues = {
  name: string;
  category: string | null;
  enabled: number;
  isHot: number;
};

export type AdminProductFilterState = {
  searchQuery: string;
  category: string;
  status: string;
  hot: string;
};

export function matchesAdminProductFilters(product: AdminProductFilterValues, filters: AdminProductFilterState): boolean {
  const query = filters.searchQuery.trim().toLocaleLowerCase();
  const matchesSearch = !query || product.name.toLocaleLowerCase().includes(query) || (product.category || "").toLocaleLowerCase().includes(query);
  const matchesCategory = filters.category === "all" || product.category === filters.category;
  const matchesStatus = filters.status === "all" || filters.status === "enabled" && product.enabled === 1 || filters.status === "disabled" && product.enabled === 0;
  const matchesHot = filters.hot === "all" || filters.hot === "hot" && product.isHot === 1 || filters.hot === "not_hot" && product.isHot === 0;
  return matchesSearch && matchesCategory && matchesStatus && matchesHot;
}
