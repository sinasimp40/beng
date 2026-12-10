import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderBBCode } from "./bbcode";

describe("BBCode HTML rendering", () => {
  it("renders raw HTML and script payloads as text", () => {
    const html = renderBBCode('<img src=x onerror="alert(1)"><script>alert(2)</script>');
    assert.doesNotMatch(html, /<img\b|<script\b/i);
    assert.match(html, /onerror=&quot;alert\(1\)&quot;/i);
    assert.match(html, /&lt;script&gt;/i);
  });

  it("blocks encoded and obfuscated executable URL schemes", () => {
    for (const payload of [
      "[url=javascript:alert(1)]open[/url]",
      "[url=java&#x73;cript:alert(1)]open[/url]",
      "[url=data:text/html,alert(1)]open[/url]",
      "[img]vbscript:alert(1)[/img]",
    ]) {
      const html = renderBBCode(payload);
      assert.doesNotMatch(html, /(?:href|src)="(?:javascript|data|vbscript):/i, payload);
      assert.match(html, /(?:href|src)="#"/i, payload);
    }
  });

  it("keeps normal HTTPS links and images usable", () => {
    const html = renderBBCode("[url=https://example.com]site[/url][img]https://example.com/a.png[/img]");
    assert.match(html, /href="https:\/\/example\.com"/);
    assert.match(html, /src="https:\/\/example\.com\/a\.png"/);
  });
});
