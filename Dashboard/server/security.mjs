import { timingSafeEqual, randomUUID } from 'node:crypto';

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 120;
const buckets = new Map();

export function sameSecret(a = '', b = '') {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

export function clientKey(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
}

export function rateLimit(req, limit = MAX_REQUESTS, scope = "api") {
  const key = scope + ":" + clientKey(req);
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.started >= WINDOW_MS) bucket = { started: now, count: 0 };
  bucket.count += 1;
  buckets.set(key, bucket);
  return { allowed: bucket.count <= limit, remaining: Math.max(0, limit - bucket.count), resetInSec: Math.ceil((WINDOW_MS - (now - bucket.started)) / 1000) };
}

export function requestId(req) {
  return req.headers['x-request-id'] || randomUUID();
}

export function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store',
  };
}
