import type { Express, Request, Response, NextFunction } from "express";
import { createHash } from "node:crypto";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import hpp from "hpp";

const loginAttempts = new Map<string, { count: number; lastAttempt: number; blockedUntil: number }>();

const loginAttemptCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, data] of loginAttempts.entries()) {
    if (now - data.lastAttempt > 15 * 60 * 1000) {
      loginAttempts.delete(key);
    }
  }
}, 60 * 1000);
loginAttemptCleanupInterval.unref();

export function checkBruteForce(req: Request, res: Response, next: NextFunction) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const key = `${ip}`;
  const now = Date.now();
  const data = loginAttempts.get(key);

  if (data && data.blockedUntil > now) {
    const remainingSeconds = Math.ceil((data.blockedUntil - now) / 1000);
    return res.status(429).json({
      error: `Too many failed attempts. Try again in ${remainingSeconds} seconds.`,
    });
  }

  next();
}

export function recordFailedLogin(req: Request) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const key = `${ip}`;
  const now = Date.now();
  const data = loginAttempts.get(key) || { count: 0, lastAttempt: now, blockedUntil: 0 };

  data.count++;
  data.lastAttempt = now;

  if (data.count >= 10) {
    data.blockedUntil = now + 15 * 60 * 1000;
    data.count = 0;
  } else if (data.count >= 5) {
    data.blockedUntil = now + 2 * 60 * 1000;
  }

  loginAttempts.set(key, data);
}

export function recordSuccessfulLogin(req: Request) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  loginAttempts.delete(`${ip}`);
}

const rateLimitOptions = {
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
};

export function isImageUploadRequest(req: Request): boolean {
  if (req.method !== "POST") return false;
  const path = req.originalUrl.split("?", 1)[0];
  return path === "/api/admin/images" || path === "/api/admin/images/upload";
}

export function imageUploadRateLimitKey(req: Request): string {
  const userId = (req as Request & { verifiedUser?: { id?: string } }).verifiedUser?.id;
  return userId ? `admin:${userId}` : `ip:${ipKeyGenerator(req.ip || "unknown")}`;
}

export function sharedRateLimitSkipsImageUpload(req: Request): boolean {
  return isImageUploadRequest(req);
}

export function isAccessGatewayRequest(req: Request): boolean {
  return req.path.startsWith("/v1/") || req.path.startsWith("/codex-6/") ||
    req.path.startsWith("/credit/v1/") || req.path.startsWith("/credit/codex-6/") ||
    req.path.startsWith("/sub/v1/") || req.path.startsWith("/sub/codex-6/") ||
    req.path.startsWith("/vietcod/v1/") || req.path.startsWith("/vietcod/codex-6/") ||
    req.path.startsWith("/api/access/v1/");
}

export function isGlobalRateLimitExempt(req: Request): boolean {
  return req.path === "/api" || req.path.startsWith("/api/") || isAccessGatewayRequest(req) ||
    req.path.startsWith("/assets") || req.path.startsWith("/@") || req.path.endsWith(".js") ||
    req.path.endsWith(".css") || req.path.startsWith("/vite-hmr") || req.path.startsWith("/ws/");
}

export function isApiRateLimitExempt(req: Request): boolean {
  const path = req.originalUrl.split("?", 1)[0];
  return isImageUploadRequest(req) || isAccessGatewayRequest(req) || path === "/api/payments/ipn";
}

export function apiRateLimitKey(req: Request): string {
  const userId = (req as Request & { verifiedUser?: { id?: string } }).verifiedUser?.id;
  return userId ? "user:" + userId : "ip:" + ipKeyGenerator(req.ip || "unknown");
}

export function accessGatewayRateLimitKey(req: Request): string {
  const authorization = typeof req.headers.authorization === "string"
    ? req.headers.authorization.replace(/^Bearer\s+/i, "").trim()
    : "";
  const headerKey = req.headers["x-api-key"] || req.headers["x-goog-api-key"];
  const apiKey = authorization || headerKey;
  return typeof apiKey === "string" && apiKey
    ? "key:" + createHash("sha256").update(apiKey).digest("hex")
    : "ip:" + ipKeyGenerator(req.ip || "unknown");
}

export const globalLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 15 * 60 * 1000,
  max: 1000,
  message: { error: "Too many requests, please try again later." },
  skip: isGlobalRateLimitExempt,
});

// Tightened to limit CPU-DoS via repeated scrypt hashing. 10 attempts per IP
// per 15 minutes is plenty for real users and pushes back hard against
// brute-force / DoS attempts. The async hash semaphore in server/auth.ts
// additionally bounds total concurrent scrypt work across all sources.
export const authLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: "Too many authentication attempts. Please try again later." },
});

export const apiLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 1 * 60 * 1000,
  max: 300,
  keyGenerator: apiRateLimitKey,
  message: { error: "Too many API requests. Please slow down." },
  skip: isApiRateLimitExempt,
});

export const accessGatewayLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 1 * 60 * 1000,
  max: 6000,
  keyGenerator: accessGatewayRateLimitKey,
  message: { error: "Too many gateway requests. Please slow down." },
  skip: (req: Request) => !isAccessGatewayRequest(req),
});

export const imageUploadLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: imageUploadRateLimitKey,
  message: { error: "Too many image uploads. Please wait before trying again." },
});

export const paymentLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 1 * 60 * 1000,
  max: 15,
  message: { error: "Too many payment requests. Please wait before trying again." },
});

// A single authenticated account can create credit top-ups from multiple IPs,
// so cap by verified user identity where available and fall back to IP for
// unauthenticated requests. The route still enforces authentication itself.
export const creditTopupLimiter = rateLimit({
  ...rateLimitOptions,
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req: Request) => {
    const userId = (req as Request & { verifiedUser?: { id?: string } }).verifiedUser?.id;
    return userId ? `user:${userId}` : `ip:${ipKeyGenerator(req.ip || "unknown")}`;
  },
  message: { error: "Too many top-up attempts. Please wait before trying again." },
});

function safeDecode(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function setupSecurity(app: Express) {
  app.disable("x-powered-by");

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
    })
  );

  app.use(hpp());

  app.use(globalLimiter);

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.removeHeader("X-Powered-By");
    res.removeHeader("Server");
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const suspiciousPatterns = [
      /(\.\.|%2e%2e)/i,
      /<script[\s>]/i,
      /javascript:/i,
      /on\w+\s*=/i,
      /union\s+(all\s+)?select/i,
      /;\s*(drop|alter|delete|insert|update|create)\s/i,
      /\/etc\/(passwd|shadow|hosts)/i,
      /\.(env|git|htaccess|htpasswd)/i,
      /wp-(admin|login|content)/i,
      /phpmyadmin/i,
    ];

    const fullUrl = req.originalUrl || req.url;
    const decoded = safeDecode(fullUrl);
    for (const pattern of suspiciousPatterns) {
      if (pattern.test(decoded)) {
        return res.status(403).json({ error: "Forbidden" });
      }
    }

    next();
  });

  console.log("[Security] All security middleware initialized");
}
