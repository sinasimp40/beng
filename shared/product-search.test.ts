import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchesProductSearch, productSearchScore } from "./product-search";

describe("product search", () => {
  it("matches names and categories case-insensitively", () => {
    assert.equal(matchesProductSearch({ name: "Claude Subscription Credits", category: "API Access" }, "CLAUDE"), true);
    assert.equal(matchesProductSearch({ name: "Canva Pro", category: "Digital Goods" }, "api"), false);
    assert.equal(matchesProductSearch({ name: "Canva Pro", category: "API Access" }, "api"), true);
  });

  it("scores earlier and word-start matches above later substring matches", () => {
    const canva = { name: "Canva Pro", category: "Digital Goods" };
    const adobe = { name: "Adobe Express", category: "Digital Goods" };
    const claude = { name: "Claude Subscription Credits", category: "API Access" };

    assert.ok((productSearchScore(canva, "r") ?? Infinity) < (productSearchScore(adobe, "r") ?? Infinity));
    assert.ok((productSearchScore(adobe, "r") ?? Infinity) < (productSearchScore(claude, "r") ?? Infinity));
    assert.ok((productSearchScore({ name: "Roblox Premium" }, "r") ?? Infinity) < (productSearchScore(canva, "r") ?? Infinity));
  });

  it("gives word-start matches priority", () => {
    assert.ok((productSearchScore({ name: "ABCD press" }, "press") ?? Infinity) < (productSearchScore({ name: "ABCDxpress" }, "press") ?? Infinity));
  });
});
