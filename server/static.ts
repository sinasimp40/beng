import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { injectThemeIntoHtml } from "./themeInjector";
import { storage } from "./storage";

function seoOrigin(req: express.Request): string {
  const configured = process.env.PUBLIC_APP_ORIGIN?.trim().replace(/\/+$/, "");
  if (configured && /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(configured)) return configured;

  const host = req.get("host")?.trim();
  if (req.protocol !== "https" || !host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return "";
  return "https://" + host;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[char] || char);
}

const clientRoutes = new Set(["/", "/admin", "/dashboard", "/reset-password", "/reviews", "/status", "/redeem-code"]);
const indexableRoutes = new Set(["/", "/reviews"]);

async function injectSeo(html: string, req: express.Request): Promise<string> {
  const origin = seoOrigin(req);
  // Express changes req.path to the wildcard mount path inside app.use("*").
  // Use the original URL so deep links never inherit the homepage metadata.
  const pathname = new URL(req.originalUrl, "http://localhost").pathname;
  let shopName = "BuyBit";
  try {
    shopName = (await storage.getSetting("shop_name"))?.trim() || shopName;
  } catch {
    // Metadata should still render with a safe fallback if the database is unavailable.
  }

  const pageUrl = origin ? origin + pathname : "";
  const pageCopy: Record<string, { title: string; description: string }> = {
    "/": {
      title: shopName + " | Digital Products & AI Access",
      description: shopName + " offers digital products and AI access with convenient crypto payments.",
    },
    "/reviews": {
      title: "Customer Reviews | " + shopName,
      description: "Read customer feedback and reviews about " + shopName + " and our digital products.",
    },
    "/status": {
      title: "Service Status | " + shopName,
      description: "Check the live availability of " + shopName + " services.",
    },
    "/redeem-code": {
      title: "Redeem an Access Code | " + shopName,
      description: "Redeem your access code securely with " + shopName + ".",
    },
  };
  const page = pageCopy[pathname] || {
    title: shopName + " | Digital Products",
    description: shopName + " - Secure digital products and AI access with convenient crypto payments.",
  };
  const canIndex = req.protocol === "https" && Boolean(origin) && indexableRoutes.has(pathname);
  const values: Record<string, string> = {
    "page-title": page.title,
    "meta-description": page.description,
    "og-title": page.title,
    "og-description": page.description,
    "og-site-name": shopName,
    "og-url": pageUrl,
    "twitter-title": page.title,
    "twitter-description": page.description,
    "canonical-url": pageUrl,
    "meta-robots": canIndex ? "index, follow" : "noindex, nofollow",
  };

  let result = html;
  for (const [id, value] of Object.entries(values)) {
    const escaped = escapeHtml(value);
    const attributePattern = new RegExp("(id=[\"']" + id + "[\"'][^>]*)(content|href)=[\"'][^\"']*[\"']", "i");
    const titlePattern = new RegExp("(<title id=[\"']" + id + "[\"']>)[^<]*(</title>)", "i");
    result = result
      .replace(attributePattern, (_match: string, prefix: string, attribute: string) => prefix + attribute + "=\"" + escaped + "\"")
      .replace(titlePattern, (_match: string, prefix: string, suffix: string) => prefix + escaped + suffix);
  }

  const imageUrl = origin ? origin + "/og-image.png" : "/og-image.png";
  result = result
    .replace(/(<meta\s+property=["']og:image["'][^>]*content=["'])[^"']*(["'])/i, (_match: string, prefix: string, suffix: string) => prefix + imageUrl + suffix)
    .replace(/(<meta\s+name=["']twitter:image["'][^>]*content=["'])[^"']*(["'])/i, (_match: string, prefix: string, suffix: string) => prefix + imageUrl + suffix);

  const schema = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: shopName,
    url: origin ? origin + "/" : "",
  }).replace(/</g, "\\u003c");
  result = result.replace(
    /(<script\s+type=["']application\/ld\+json["']\s+id=["']site-schema["']>)[\s\S]*?(<\/script>)/i,
    (_match: string, prefix: string, suffix: string) => prefix + schema + suffix,
  );

  return result;
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      "Could not find the build directory: " + distPath + ", make sure to build the client first",
    );
  }

  app.get("/robots.txt", (req, res) => {
    const origin = seoOrigin(req);
    const sitemapLine = origin ? "Sitemap: " + origin + "/sitemap.xml\n" : "";
    res.type("text/plain").send(
      "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /ws/\n" + sitemapLine,
    );
  });

  app.get("/sitemap.xml", (req, res) => {
    const origin = seoOrigin(req);
    if (!origin) return res.status(503).type("text/plain").send("Public site origin unavailable");
    const urls = ["/", "/reviews"];
    const entries = urls.map((url) => "<url><loc>" + origin + url + "</loc></url>").join("");
    res.type("application/xml").send(
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?><urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">" + entries + "</urlset>",
    );
  });

  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const requestUrl = new URL(req.originalUrl, "http://localhost");
    const pathname = requestUrl.pathname;
    const normalizedPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
    if (pathname !== normalizedPath && clientRoutes.has(normalizedPath)) {
      requestUrl.pathname = normalizedPath;
      return res.redirect(301, requestUrl.pathname + requestUrl.search);
    }
    next();
  });

  // Disable automatic index.html delivery so the root page gets the same
  // canonical, social, and theme metadata as other SPA routes.
  app.use(express.static(distPath, { index: false }));

  app.use("*", async (req, res) => {
    const pathname = new URL(req.originalUrl, "http://localhost").pathname;
    const statusCode = clientRoutes.has(pathname) ? 200 : 404;
    const origin = seoOrigin(req);
    const canIndex = req.protocol === "https" && Boolean(origin) && indexableRoutes.has(pathname);
    res.setHeader("X-Robots-Tag", canIndex ? "index, follow" : "noindex, nofollow");
    try {
      const indexPath = path.resolve(distPath, "index.html");
      let html = await fs.promises.readFile(indexPath, "utf-8");
      try {
        html = await injectThemeIntoHtml(html);
      } catch {
        // Keep serving the storefront when a theme setting cannot be loaded.
      }
      html = await injectSeo(html, req);
      res.status(statusCode).set({ "Content-Type": "text/html" }).send(html);
    } catch {
      res.status(statusCode).sendFile(path.resolve(distPath, "index.html"));
    }
  });
}
