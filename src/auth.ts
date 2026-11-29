export interface AuthEnv {
  DB: D1Database;
  READER_PASSWORD?: string;
  SESSION_SECRET?: string;
  SYNC_TOKEN?: string;
}

export type AuthResult =
  | { ok: true; mode: "cookie" | "sync" }
  | { ok: false; status: 401 | 403; error: string };

const COOKIE_NAME = "inkos_reader_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BURST_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_BURST = 10;
const MAX_ISOLATE_ENTRIES = 1024;

const LOGIN_RL_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS login_rate_limits (
  ip TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`;

interface IsolateLoginEntry {
  failures: number;
  windowStart: number;
  blockedUntil: number;
  burstStamps: number[];
}

const isolateLoginMap = new Map<string, IsolateLoginEntry>();
const encoder = new TextEncoder();

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(hashA, hashB);
  }
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  if (viewA.byteLength !== viewB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < viewA.byteLength; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function createSessionCookie(secret: string, secure: boolean): Promise<string> {
  const payload = JSON.stringify({
    v: 1,
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomUUID(),
  });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sig));
  const token = `${payloadB64}.${sigB64}`;
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const secureFlag = secure ? "; Secure" : "";
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureFlag}`;
}

export function clearSessionCookie(secure: boolean): string {
  const secureFlag = secure ? "; Secure" : "";
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`;
}

export async function verifySyncToken(request: Request, env: AuthEnv): Promise<boolean> {
  const expectedSync = (env.SYNC_TOKEN || "").trim();
  if (!expectedSync) return false;

  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return false;

  const providedToken = authHeader.slice(7).trim();
  if (!providedToken || providedToken.length > 512) return false;

  return timingSafeEqualStrings(providedToken, expectedSync);
}

export async function verifyCookieSession(request: Request, env: AuthEnv): Promise<boolean> {
  const secret = env.SESSION_SECRET || env.READER_PASSWORD || "";
  if (!secret) return false;

  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return false;

  let token = "";
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) {
      token = rest.join("=");
      break;
    }
  }
  if (!token) return false;

  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return false;
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);

  const sigBytes = fromBase64Url(sigB64);
  if (!sigBytes) return false;

  const key = await getHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes.buffer as ArrayBuffer,
    encoder.encode(payloadB64)
  );
  if (!valid) return false;

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) return false;

  try {
    const data = JSON.parse(new TextDecoder().decode(payloadBytes)) as { exp?: number };
    if (!data.exp || Date.now() > data.exp) return false;
    return true;
  } catch {
    return false;
  }
}

/** Strict Bearer SYNC_TOKEN guard for destructive/sync/bot-reply endpoints. */
export async function requireSyncToken(request: Request, env: AuthEnv): Promise<AuthResult> {
  if (await verifySyncToken(request, env)) {
    return { ok: true, mode: "sync" };
  }
  if (await verifyCookieSession(request, env)) {
    return { ok: false, status: 403, error: "无权限执行该管理或同步操作（需要 SYNC_TOKEN）" };
  }
  return { ok: false, status: 401, error: "未授权，需要有效的 Bearer SYNC_TOKEN" };
}

/** Reader session guard (accepts reader session cookie or valid Bearer SYNC_TOKEN, never Bearer READER_PASSWORD). */
export async function requireReaderSession(request: Request, env: AuthEnv): Promise<AuthResult> {
  if (await verifySyncToken(request, env)) {
    return { ok: true, mode: "sync" };
  }
  if (await verifyCookieSession(request, env)) {
    return { ok: true, mode: "cookie" };
  }
  return { ok: false, status: 401, error: "未授权，请先输入阅读密码登录" };
}

export async function verifySessionRequest(request: Request, env: AuthEnv): Promise<boolean> {
  const result = await requireReaderSession(request, env);
  return result.ok;
}

export function assertSameOriginCsrf(request: Request, url: URL): { ok: true } | { ok: false; error: string } {
  const fetchSite = (request.headers.get("Sec-Fetch-Site") || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") {
    return { ok: false, error: "禁止跨站请求（CSRF 拦截）" };
  }

  const originHeader = (request.headers.get("Origin") || "").trim();
  if (originHeader) {
    let parsedOrigin = "";
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      return { ok: false, error: "无效的 Origin 请求头" };
    }
    if (parsedOrigin !== url.origin) {
      return { ok: false, error: "禁止跨源请求（Origin 不匹配）" };
    }
    return { ok: true };
  }

  if (fetchSite === "same-origin") {
    return { ok: true };
  }

  return { ok: false, error: "缺少同源校验请求头（Origin）" };
}

export function getClientIp(request: Request): string {
  return (request.headers.get("CF-Connecting-IP") || "").trim() || "local";
}

function ensureIsolateEntry(ip: string, now: number): IsolateLoginEntry {
  if (isolateLoginMap.size >= MAX_ISOLATE_ENTRIES && !isolateLoginMap.has(ip)) {
    for (const [k, v] of isolateLoginMap.entries()) {
      if (v.blockedUntil <= now && now - v.windowStart >= LOGIN_WINDOW_MS) {
        isolateLoginMap.delete(k);
      }
    }
    if (isolateLoginMap.size >= MAX_ISOLATE_ENTRIES) {
      const oldest = isolateLoginMap.keys().next().value;
      if (oldest !== undefined) isolateLoginMap.delete(oldest);
    }
  }
  let entry = isolateLoginMap.get(ip);
  if (!entry || (entry.blockedUntil <= now && now - entry.windowStart >= LOGIN_WINDOW_MS)) {
    entry = { failures: 0, windowStart: now, blockedUntil: 0, burstStamps: [] };
    isolateLoginMap.set(ip, entry);
  }
  entry.burstStamps = entry.burstStamps.filter((ts) => now - ts < LOGIN_BURST_WINDOW_MS);
  return entry;
}

async function withLoginRateLimitTable<T>(db: D1Database, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err).toLowerCase();
    if (!msg.includes("no such table")) throw err;
    await db.prepare(LOGIN_RL_SCHEMA_SQL).run();
    return op();
  }
}

export async function checkLoginRateLimit(
  env: AuthEnv,
  ip: string,
  now = Date.now()
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const local = ensureIsolateEntry(ip, now);
  if (local.blockedUntil > now) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((local.blockedUntil - now) / 1000)) };
  }
  if (local.burstStamps.length >= LOGIN_MAX_BURST) {
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_BURST_WINDOW_MS - (now - local.burstStamps[0])) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  local.burstStamps.push(now);

  if (env.DB) {
    try {
      const row = await withLoginRateLimitTable(env.DB, () =>
        env.DB.prepare(`SELECT failures, window_start, blocked_until FROM login_rate_limits WHERE ip = ?1`)
          .bind(ip)
          .first<{ failures: number; window_start: number; blocked_until: number }>()
      );
      if (row && row.blocked_until > now) {
        local.blockedUntil = row.blocked_until;
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((row.blocked_until - now) / 1000)) };
      }
    } catch {
      // Fall back to isolate rate limit if D1 read fails
    }
  }

  return { allowed: true };
}

export async function recordLoginFailure(
  env: AuthEnv,
  ip: string,
  now = Date.now()
): Promise<{ blocked: boolean; retryAfterSeconds: number }> {
  const local = ensureIsolateEntry(ip, now);
  local.failures += 1;
  if (local.failures >= LOGIN_MAX_FAILURES) {
    local.blockedUntil = now + LOGIN_LOCKOUT_MS;
  }

  let blockedUntil = local.blockedUntil;
  if (env.DB) {
    try {
      await withLoginRateLimitTable(env.DB, async () => {
        const existing = await env.DB.prepare(
          `SELECT failures, window_start, blocked_until FROM login_rate_limits WHERE ip = ?1`
        )
          .bind(ip)
          .first<{ failures: number; window_start: number; blocked_until: number }>();

        const freshWindow = !existing || (existing.blocked_until <= now && now - existing.window_start >= LOGIN_WINDOW_MS);
        const failures = freshWindow ? 1 : existing.failures + 1;
        const windowStart = freshWindow ? now : existing.window_start;
        const nextBlocked = failures >= LOGIN_MAX_FAILURES ? now + LOGIN_LOCKOUT_MS : 0;
        if (nextBlocked > blockedUntil) {
          blockedUntil = nextBlocked;
          local.blockedUntil = nextBlocked;
        }

        await env.DB.prepare(
          `INSERT INTO login_rate_limits (ip, failures, window_start, blocked_until, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(ip) DO UPDATE SET
             failures = excluded.failures,
             window_start = excluded.window_start,
             blocked_until = excluded.blocked_until,
             updated_at = excluded.updated_at`
        )
          .bind(ip, failures, windowStart, nextBlocked, now)
          .run();
      });
    } catch {
      // Keep isolate lockout state
    }
  }

  return {
    blocked: blockedUntil > now,
    retryAfterSeconds: blockedUntil > now ? Math.max(1, Math.ceil((blockedUntil - now) / 1000)) : 0,
  };
}

export async function clearLoginFailures(env: AuthEnv, ip: string, now = Date.now()): Promise<void> {
  isolateLoginMap.delete(ip);
  if (!env.DB) return;
  try {
    await withLoginRateLimitTable(env.DB, () =>
      env.DB.batch([
        env.DB.prepare(`DELETE FROM login_rate_limits WHERE ip = ?1`).bind(ip),
        env.DB.prepare(`DELETE FROM login_rate_limits WHERE blocked_until <= ?1 AND window_start < ?2`).bind(
          now,
          now - LOGIN_WINDOW_MS
        ),
      ])
    );
  } catch {
    // Ignore cleanup errors
  }
}

export function resetLoginRateLimitsForTests(): void {
  isolateLoginMap.clear();
}
