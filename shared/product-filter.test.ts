import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchesAdminProductFilters } from "./product-filter";

describe("admin product filters", () => {
  const product = { name: "Unlimited API · 1 Day", category: "codex-6", enabled: 1, isHot: 1 };
  const all = { searchQuery: "", category: "all", status: "all", hot: "all" };

  it("searches names and categories case-insensitively without matching descriptions", () => {
    assert.equal(matchesAdminProductFilters(product, { ...all, searchQuery: "un" }), true);
    assert.equal(matchesAdminProductFilters({ ...product, name: "Canva Pro", category: "Digital Goods" }, { ...all, searchQuery: "un" }), false);
    assert.equal(matchesAdminProductFilters({ ...product, name: "Canva Pro", category: "Unlimited Access" }, { ...all, searchQuery: "UNLIMITED" }), true);
  });

  it("combines search, category, enabled status, and hot filters", () => {
    assert.equal(matchesAdminProductFilters(product, { searchQuery: "api", category: "codex-6", status: "enabled", hot: "hot" }), true);
    assert.equal(matchesAdminProductFilters(product, { searchQuery: "api", category: "codex-6", status: "disabled", hot: "hot" }), false);
    assert.equal(matchesAdminProductFilters(product, { searchQuery: "api", category: "Other", status: "enabled", hot: "hot" }), false);
    assert.equal(matchesAdminProductFilters(product, { searchQuery: "api", category: "codex-6", status: "enabled", hot: "not_hot" }), false);
  });
});
