import assert from "node:assert/strict";
import { describe, it } from "node:test";
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:1/test";
const { resolveMarketingImageUrl, renderMarketingProductCards } = await import("./services/marketingService");

describe("marketing product imagery", () => {
  it("makes locally hosted uploads absolute for email clients", () => {
    assert.equal(resolveMarketingImageUrl("/uploads/item.png", "https://buybit.cloud"), "https://buybit.cloud/uploads/item.png");
    assert.equal(resolveMarketingImageUrl("uploads/item.png", "https://buybit.cloud"), "https://buybit.cloud/uploads/item.png");
    assert.equal(resolveMarketingImageUrl("https://cdn.example.com/item.png?v=2", "https://buybit.cloud"), "https://cdn.example.com/item.png?v=2");
    assert.equal(resolveMarketingImageUrl("/uploads/item.png", "https://new-domain.example"), "https://new-domain.example/uploads/item.png");
  });

  it("rejects unsafe and empty image sources", () => {
    for (const value of [null, "", "javascript:alert(1)", "file:///tmp/item.png", "https://user:password@example.com/item.png"]) {
      assert.equal(resolveMarketingImageUrl(value, "https://buybit.cloud"), null);
    }
  });

  it("renders the uploaded product image and escaped product details", () => {
    const html = renderMarketingProductCards([{ id: "product-1", name: "Featured <Access>", description: 'Fresh "product"', price: 1.2, imageUrl: "/uploads/item.png" } as any], "https://buybit.cloud");
    assert.ok(html.includes('src="https://buybit.cloud/uploads/item.png"'));
    assert.ok(html.includes("Featured &lt;Access&gt;"));
    assert.ok(html.includes("$1.20"));
    assert.ok(!html.includes("<Access>"));
  });

  it("omits broken img tags when a product has no image", () => {
    const html = renderMarketingProductCards([{ name: "Access", description: "", price: 1.2, imageUrl: null } as any], "https://buybit.cloud");
    assert.ok(!html.includes("<img"));
    assert.ok(html.includes("View in store"));
  });
});
