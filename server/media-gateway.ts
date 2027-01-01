/**
 * Rewrites provider poll endpoints in structured media-generation responses.
 * Download URLs may be signed or hosted elsewhere, so they remain untouched.
 */
export function publicMediaResponse(value: unknown, origin: string): unknown {
  if (Array.isArray(value)) return value.map(item => publicMediaResponse(item, origin));
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).map(([name, item]) => {
    if (["poll_url", "video_url", "image_url", "download_url", "url"].includes(name) && typeof item === "string") {
      try {
        const url = new URL(item);
        if (url.protocol === "https:" && url.hostname.toLowerCase() === "router.vietcod.com" && !url.port && !url.username && !url.password && /^\/v1\/(?:videos|images)\/[a-z0-9_-]+(?:\/(?:download|content))?$/i.test(url.pathname)) {
          return [name, origin + url.pathname + url.search + url.hash];
        }
      } catch {
        // Leave malformed or non-provider URLs unchanged.
      }
    }
    return [name, publicMediaResponse(item, origin)];
  }));
}
