import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isLoopbackAddress } from './network.mjs';

const COOKIE_NAME = 'landrop_auth';
const RATE_LIMIT_MAX_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

const failedAttempts = new Map();

export async function ensureSecret(storageDir) {
  await fs.mkdir(storageDir, { recursive: true });
  const secretPath = path.join(storageDir, '.secret');
  try {
    const existing = (await fs.readFile(secretPath, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return existing;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  await fs.writeFile(secretPath, secret, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

export function computeSessionToken(secret, pin) {
  return crypto
    .createHmac('sha256', String(secret))
    .update(`landrop-v1:${String(pin ?? '').trim()}`)
    .digest('hex');
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

export function verifyPin(inputPin, expectedPin) {
  if (typeof inputPin !== 'string' && typeof inputPin !== 'number') return false;
  const a = sha256Buffer(String(inputPin).trim());
  const b = sha256Buffer(String(expectedPin ?? '').trim());
  return crypto.timingSafeEqual(a, b);
}

export function parseCookies(req) {
  const header = req.headers?.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

export function isAuthenticated(req, config, secret) {
  const remoteIp = req.socket?.remoteAddress || '';
  const isLocalhost = isLoopbackAddress(remoteIp);

  if (config.trustLocalhost && isLocalhost) {
    return { ok: true, isLocalhost: true };
  }

  const cookies = parseCookies(req);
  const provided = cookies[COOKIE_NAME];
  if (typeof provided === 'string' && provided.length > 0) {
    const expected = computeSessionToken(secret, config.pin);
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { ok: true, isLocalhost };
    }
  }

  return { ok: false, isLocalhost };
}

export function buildAuthCookie(token) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`;
}

export function buildLogoutCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function pruneEntry(ip, now) {
  const entry = failedAttempts.get(ip);
  if (!entry) return null;
  if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    failedAttempts.delete(ip);
    return null;
  }
  return entry;
}

export function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = pruneEntry(ip, now);
  if (!entry) return { allowed: true, retryAfterSec: 0 };
  if (entry.count >= RATE_LIMIT_MAX_ATTEMPTS) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((RATE_LIMIT_WINDOW_MS - (now - entry.windowStart)) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = pruneEntry(ip, now);
  if (!entry) {
    failedAttempts.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

export function clearLoginFailures(ip) {
  failedAttempts.delete(ip);
}
