import assert from "node:assert/strict";
import { describe, it } from "node:test";
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:1/test";
const { marketingEmailBlockReason, EDITABLE_MARKETING_STATUSES, MANAGEABLE_MARKETING_RECIPIENT_STATUSES, marketingRecipientCanBeRemoved, resolveMarketingImageUrl, renderMarketingProductCards, sanitizeMarketingHtml, shouldAppendMarketingUnsubscribe } = await import("./services/marketingService");

describe("custom marketing templates", () => {
  it("does not append a footer to custom HTML and preserves the product-campaign fallback", () => {
    assert.equal(shouldAppendMarketingUnsubscribe("<main>My own message</main>", "[]"), false);
    assert.equal(shouldAppendMarketingUnsubscribe('<a href="{{unsubscribeUrl}}">Opt out</a>', "[\"product-1\"]"), false);
    assert.equal(shouldAppendMarketingUnsubscribe("<main>Product update</main>", "[\"product-1\"]"), true);
  });

  it("keeps CSS while removing executable markup and handlers", () => {
    const html = sanitizeMarketingHtml('<style>.notice{color:red}</style><div onclick="alert(1)">Hi</div><script>alert(2)</script><a href="javascript:alert(3)">Open</a>');
    assert.match(html, /\.notice\{color:red\}/);
    assert.doesNotMatch(html, /script|onclick|alert\(2\)/i);
    assert.match(html, /href="#"/);
  });

  it("rejects entity-obfuscated script links and unsafe CSS while keeping normal styling", () => {
    const html = sanitizeMarketingHtml('<style>@import url("https://tracker.example/x.css");.notice{color:red;background-image:url(javascript:alert(1))}.safe{font-weight:bold}</style><a href="java&#x73;cript:alert(1)">Open</a><p style="color:blue;behavior:url(#default#xss);font-size:14px;background-image:u&#x72;l(javascript:alert(2))">Hi</p>');
    assert.doesNotMatch(html, /@import|javascript:|behavior:/i);
    assert.match(html, /href="#"/);
    assert.match(html, /color:red/);
    assert.match(html, /font-weight:bold/);
    assert.match(html, /font-size:14px/);
  });
});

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


describe("marketing recipient safeguards", () => {
  it("excludes every admin account and unsubscribed email from campaign audiences", () => {
    const users = [
      { email: "admin@example.com", role: "admin", banned: 0 },
      { email: "customer@example.com", role: "user", banned: 0 },
      { email: "banned@example.com", role: "user", banned: 1 },
    ];
    assert.match(marketingEmailBlockReason("admin@example.com", users, []) || "", /Admin accounts are excluded/);
    assert.match(marketingEmailBlockReason("ADMIN@example.com", users, []) || "", /Admin accounts are excluded/);
    assert.match(marketingEmailBlockReason("banned@example.com", users, []) || "", /banned/);
    assert.match(marketingEmailBlockReason("customer@example.com", users, [{ email: "customer@example.com" }]) || "", /unsubscribed/);
    assert.equal(marketingEmailBlockReason("customer@example.com", users, []), null);
  });

  it("also excludes the acting admin email when that account is not present in the user query", () => {
    assert.match(marketingEmailBlockReason("owner@example.com", [], [], "owner@example.com") || "", /Admin accounts are excluded/);
  });

  it("allows audience cleanup while preserving sent and in-flight delivery records", () => {
    for (const status of ["pending", "failed", "cancelled"]) assert.equal(marketingRecipientCanBeRemoved(status), true);
    for (const status of ["sent", "sending", "removed", "unknown"]) assert.equal(marketingRecipientCanBeRemoved(status), false);
  });
});


describe("marketing campaign status permissions", () => {
  it("allows cleanup of cancelled and failed campaigns without allowing a rebuild", () => {
    for (const status of ["draft", "prepared", "paused", "cancelled", "failed"]) {
      assert.equal(MANAGEABLE_MARKETING_RECIPIENT_STATUSES.includes(status as any), true);
    }
    for (const status of ["cancelled", "failed", "sending", "completed"]) {
      assert.equal(EDITABLE_MARKETING_STATUSES.includes(status as any), false);
    }
    assert.equal(MANAGEABLE_MARKETING_RECIPIENT_STATUSES.includes("sending" as any), false);
  });
});
