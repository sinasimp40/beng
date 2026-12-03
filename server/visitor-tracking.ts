import { BlockList, isIP } from "node:net";
import type { Request } from "express";

export type VisitorTracking = { ipAddress: string | null; country: string | null };

// Trust only the official Cloudflare edge networks and the local Nginx hop.
const cloudflare = new BlockList();
for (const cidr of [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
]) {
  const [address, prefix] = cidr.split("/");
  cloudflare.addSubnet(address, Number(prefix), isIP(address) === 6 ? "ipv6" : "ipv4");
}
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

export function normalizeIp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ip = value.trim().replace(/^::ffff:(?=\d+\.)/i, "");
  return isIP(ip) ? ip : null;
}
function inNetwork(value: unknown, list: BlockList): boolean {
  const ip = normalizeIp(value);
  return ip ? list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4") : false;
}
export function isTrustedProxy(address: string): boolean {
  return inNetwork(address, loopback) || inNetwork(address, cloudflare);
}
export function normalizeCountry(value: unknown): string | null {
  return typeof value === "string" && /^[a-z]{2}$/i.test(value) && value.toUpperCase() !== "XX" ? value.toUpperCase() : null;
}
export function visitorTracking(req: Request, role?: string): VisitorTracking {
  if (role === "admin") return { ipAddress: null, country: null };
  const fromCloudflare = inNetwork(req.socket.remoteAddress, cloudflare) || req.ips.some(ip => inNetwork(ip, cloudflare));
  const edgeIp = fromCloudflare ? normalizeIp(req.get("cf-connecting-ipv6")) || normalizeIp(req.get("cf-connecting-ip")) : null;
  return {
    ipAddress: edgeIp || normalizeIp(req.ip) || normalizeIp(req.socket.remoteAddress),
    country: fromCloudflare ? normalizeCountry(req.get("cf-ipcountry")) : null,
  };
}

export type AdminTrackingIdentity = { id?: string; email?: string; role?: string };
export function adminTrackingPredicate(accounts: AdminTrackingIdentity[]) {
  const admins = accounts.filter(account => account.role === "admin");
  const ids = new Set(admins.map(account => account.id).filter(Boolean));
  const emails = new Set(admins.map(account => account.email?.toLowerCase()).filter(Boolean));
  return (value: { userId?: unknown; actorUserId?: unknown; email?: unknown; actorEmail?: unknown; role?: unknown }) =>
    value.role === "admin" || ids.has(String(value.userId || value.actorUserId || "")) ||
    emails.has(String(value.email || value.actorEmail || "").toLowerCase());
}
export function sanitizeTracking<T extends Record<string, unknown>>(row: T, administrator: boolean): T & VisitorTracking {
  const sanitized = { ...row, ipAddress: administrator ? null : normalizeIp(row.ipAddress ?? row.ip_address ?? row.ip), country: administrator ? null : normalizeCountry(row.country) };
  if (administrator && "lastSeenAt" in sanitized) (sanitized as Record<string, unknown>).lastSeenAt = null;
  delete sanitized.ip_address;
  delete sanitized.ip;
  return sanitized;
}
