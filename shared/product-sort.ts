/**
 * Deterministic product-name ordering shared by the storefront, admin, and API.
 * Numeric runs are compared numerically, so $100 always comes before $1000.
 */
export function naturalProductNameCompare(left: string, right: string): number {
  const tokenize = (value: string) => value.trim().toLocaleLowerCase().match(/\d+(?:\.\d+)?|\D+/g) ?? [];
  const a = tokenize(left);
  const b = tokenize(right);
  const count = Math.max(a.length, b.length);

  for (let index = 0; index < count; index += 1) {
    const aToken = a[index];
    const bToken = b[index];
    if (aToken === undefined) return -1;
    if (bToken === undefined) return 1;

    const aNumber = /^\d/.test(aToken);
    const bNumber = /^\d/.test(bToken);
    if (aNumber && bNumber) {
      const difference = Number(aToken) - Number(bToken);
      if (difference !== 0) return difference;
      // Keep 02 and 2 deterministic when their numeric value is the same.
      if (aToken.length !== bToken.length) return aToken.length - bToken.length;
      continue;
    }
    if (aNumber !== bNumber) return aNumber ? -1 : 1;

    const difference = aToken.localeCompare(bToken, undefined, { sensitivity: "base" });
    if (difference !== 0) return difference;
  }

  return left.localeCompare(right, undefined, { sensitivity: "base" });
}

export function naturalProductCompare<T extends { name: string; id?: string }>(left: T, right: T): number {
  return naturalProductNameCompare(left.name, right.name) || (left.id ?? "").localeCompare(right.id ?? "");
}