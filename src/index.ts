import { COLLAB_RULES } from "./collab-rules";
import {
  AuthEnv,
  assertSameOriginCsrf,
  checkLoginRateLimit,
  clearLoginFailures,
  clearSessionCookie,
  createSessionCookie,
  getClientIp,
  recordLoginFailure,
  requireReaderSession,
  requireSyncToken,
  resetLoginRateLimitsForTests,
  timingSafeEqualStrings,
} from "./auth";
import { renderLoginPage, renderReaderApp } from "./ui";

export { resetLoginRateLimitsForTests };

export interface Env extends AuthEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  READER_PASSWORD?: string;
  SESSION_SECRET?: string;
  SYNC_TOKEN?: string;
  /** Optional webhook URL for assistant / feedback wakes (Grok Bot routine). */
  ASSISTANT_WEBHOOK_URL?: string;
  FEEDBACK_WEBHOOK_URL?: string;
  /** Optional full Authorization header value, e.g. "Bearer <webhook-key>". */
  ASSISTANT_WEBHOOK_AUTH?: string;
  FEEDBACK_WEBHOOK_AUTH?: string;
  /** Grok Bot agent id for grokbot:// deep links */
  GROKBOT_AGENT_ID?: string;
  SITE_NAME?: string;
}

const HTML_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://cloudflareinsights.com",
].join("; ");

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": API_CSP,
      ...extraHeaders,
    },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": HTML_CSP,
      ...extraHeaders,
    },
  });
}

async function recalculateBookStats(db: D1Database, bookId: string): Promise<void> {
  const stats = await db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(word_count), 0) AS words, COALESCE(MAX(chapter_num), 0) AS max_num
       FROM chapters WHERE book_id = ?1`
    )
    .bind(bookId)
    .first<{ cnt: number; words: number; max_num: number }>();

  let latestTitle = "";
  if (stats && stats.max_num > 0) {
    const latest = await db
      .prepare(`SELECT title FROM chapters WHERE book_id = ?1 AND chapter_num = ?2`)
      .bind(bookId, stats.max_num)
      .first<{ title: string }>();
    latestTitle = latest?.title || "";
  }

  await db
    .prepare(
      `UPDATE books
       SET chapter_count = ?1,
           word_count = ?2,
           latest_chapter_num = ?3,
           latest_chapter_title = ?4,
           updated_at = ?5
       WHERE id = ?6`
    )
    .bind(
      stats?.cnt || 0,
      stats?.words || 0,
      stats?.max_num || 0,
      latestTitle,
      new Date().toISOString(),
      bookId
    )
    .run();
}

async function fireWebhook(
  url: string | undefined,
  payload: Record<string, unknown>,
  authHeader?: string
): Promise<{ ok: boolean; skipped?: boolean; status?: number; error?: string }> {
  if (!url) return { ok: false, skipped: true };
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const auth = (authHeader || "").trim();
    if (auth) headers["Authorization"] = auth;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const text = await res.text();
      // Never echo Authorization values; keep body short and strip bearer-looking tokens.
      const safe = text.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 200);
      return { ok: false, status: res.status, error: `webhook HTTP ${res.status}: ${safe}` };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Feedback types that the local writer consumes (the bot webhook is not woken for these). */
const WRITER_TICKET_TYPES = new Set(["chapter-fix", "guidance"]);
const FEEDBACK_STATUSES = new Set(["pending", "applied", "failed", "rejected", "cancelled", "done"]);
const FEEDBACK_FINAL_STATUSES = new Set(["applied", "failed", "rejected"]);
const MAX_FIX_PATCHES = 10;
const MAX_PATCH_FIND_CHARS = 400;
const MAX_PATCH_REPLACE_CHARS = 600;
const MAX_GUIDANCE_CHARS = 500;

type WriterTicket =
  | { ok: true; targetRef: string; payload: Record<string, unknown> }
  | { ok: false; error: string };

/** Shape-check a writer ticket. The local writer re-validates against the real chapter text. */
function parseWriterTicket(targetType: string, targetRef: string, note: string, body: Record<string, unknown>): WriterTicket {
  if (targetType === "guidance") {
    if (note.length > MAX_GUIDANCE_CHARS) {
      return { ok: false, error: `guidance note must be at most ${MAX_GUIDANCE_CHARS} characters` };
    }
    const until = Number(body.until_chapter ?? body.untilChapter ?? 0);
    const payload: Record<string, unknown> = {};
    if (Number.isInteger(until) && until > 0) payload.until_chapter = until;
    return { ok: true, targetRef, payload };
  }

  const chapter = Number(targetRef);
  if (!Number.isInteger(chapter) || chapter < 1) {
    return { ok: false, error: "chapter-fix requires target_ref = chapter number" };
  }
  const raw = body.patches;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FIX_PATCHES) {
    return { ok: false, error: `chapter-fix requires patches: 1-${MAX_FIX_PATCHES} items of { find, replace }` };
  }
  const patches: Array<{ find: string; replace: string }> = [];
  for (let i = 0; i < raw.length; i++) {
    const item = (raw[i] || {}) as Record<string, unknown>;
    if (typeof item.find !== "string" || typeof item.replace !== "string") {
      return { ok: false, error: `patches[${i}]: find and replace must be strings` };
    }
    if (!item.find.trim() || item.find.length > MAX_PATCH_FIND_CHARS) {
      return { ok: false, error: `patches[${i}]: find must be 1-${MAX_PATCH_FIND_CHARS} characters` };
    }
    if (item.replace.length > MAX_PATCH_REPLACE_CHARS) {
      return { ok: false, error: `patches[${i}]: replace must be at most ${MAX_PATCH_REPLACE_CHARS} characters` };
    }
    if (item.find === item.replace) {
      return { ok: false, error: `patches[${i}]: find and replace are identical` };
    }
    patches.push({ find: item.find, replace: item.replace });
  }
  return { ok: true, targetRef: String(chapter), payload: { patches } };
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

async function readJsonObject(
  request: Request
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, response: jsonResponse({ ok: false, error: "请求格式错误（需要有效的 JSON 对象）" }, 400) };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: jsonResponse({ ok: false, error: "请求格式错误（JSON 解析失败）" }, 400) };
  }
}

function safeDecodeParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes("\0")) return null;
    return decoded;
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleFetch(request, env, ctx);
    } catch (err) {
      console.error("Unhandled worker error:", err);
      return jsonResponse({ ok: false, error: "服务器内部错误" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function handleFetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const isSecure = url.protocol === "https:";

    if (pathname === "/health") {
      return jsonResponse({ ok: true, service: "inkos-novel-reader", version: "2.0-fancy" });
    }

    // Public auth routes
    if (pathname === "/api/login" && request.method === "POST") {
      const csrf = assertSameOriginCsrf(request, url);
      if (!csrf.ok) {
        return jsonResponse({ ok: false, error: csrf.error }, 403);
      }
      const clientIp = getClientIp(request);
      const rl = await checkLoginRateLimit(env, clientIp);
      if (!rl.allowed) {
        return jsonResponse(
          { ok: false, error: "登录尝试过于频繁，请稍后再试" },
          429,
          { "Retry-After": String(rl.retryAfterSeconds) }
        );
      }

      const parsedLogin = await readJsonObject(request);
      if (!parsedLogin.ok) return parsedLogin.response;
      const body = parsedLogin.data;
      const password = typeof body.password === "string" ? body.password.trim() : "";
      const expectedPassword = env.READER_PASSWORD || "";
      if (!expectedPassword) {
        return jsonResponse({ ok: false, error: "服务端尚未配置阅读密码" }, 500);
      }
      if (!password || password.length > 512) {
        const fail = await recordLoginFailure(env, clientIp);
        if (fail.blocked) {
          return jsonResponse(
            { ok: false, error: "登录尝试次数过多，已暂时锁定" },
            429,
            { "Retry-After": String(fail.retryAfterSeconds) }
          );
        }
        return jsonResponse({ ok: false, error: "阅读密码不正确，请核对后重试" }, 401);
      }
      const matched = await timingSafeEqualStrings(password, expectedPassword);
      if (!matched) {
        const fail = await recordLoginFailure(env, clientIp);
        if (fail.blocked) {
          return jsonResponse(
            { ok: false, error: "登录尝试次数过多，已暂时锁定" },
            429,
            { "Retry-After": String(fail.retryAfterSeconds) }
          );
        }
        return jsonResponse({ ok: false, error: "阅读密码不正确，请核对后重试" }, 401);
      }
      await clearLoginFailures(env, clientIp);
      const secret = env.SESSION_SECRET || expectedPassword;
      const cookie = await createSessionCookie(secret, isSecure);
      return jsonResponse({ ok: true }, 200, { "Set-Cookie": cookie });
    }

    if (pathname === "/api/logout" && request.method === "POST") {
      const csrf = assertSameOriginCsrf(request, url);
      if (!csrf.ok) {
        return jsonResponse({ ok: false, error: csrf.error }, 403);
      }
      return jsonResponse({ ok: true }, 200, {
        "Set-Cookie": clearSessionCookie(isSecure),
      });
    }

    // Public site icons (no auth — browsers fetch favicon before login)
    if (
      request.method === "GET" &&
      (pathname === "/favicon.ico" ||
        pathname === "/favicon-16.png" ||
        pathname === "/favicon-32.png" ||
        pathname === "/apple-touch-icon.png" ||
        pathname === "/icon-192.png" ||
        pathname === "/icon-512.png" ||
        pathname === "/reader-app.css")
    ) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404) {
        return new Response("Icon not found", {
          status: 404,
          headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" },
        });
      }
      const headers = new Headers(assetRes.headers);
      if (pathname === "/reader-app.css") {
        headers.set("Cache-Control", "no-cache");
        headers.set("Content-Type", "text/css; charset=utf-8");
      } else {
        headers.set("Cache-Control", "public, max-age=604800");
      }
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Frame-Options", "DENY");
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }

    // Sync/Admin-only routes (strict Bearer SYNC_TOKEN ONLY — reader cookies forbidden!)
    const bookMatch = pathname.match(/^\/api\/books\/([^/]+)$/);
    const isSyncProtectedRoute =
      (Boolean(bookMatch) && request.method === "DELETE") ||
      pathname.startsWith("/api/sync/") ||
      (pathname === "/api/feedback/update" && request.method === "POST") ||
      (pathname === "/api/assistant/reply" && request.method === "POST");

    if (isSyncProtectedRoute) {
      const syncAuth = await requireSyncToken(request, env);
      if (!syncAuth.ok) {
        return jsonResponse({ ok: false, error: syncAuth.error }, syncAuth.status);
      }
      const originHeader = (request.headers.get("Origin") || "").trim();
      if (originHeader) {
        const csrf = assertSameOriginCsrf(request, url);
        if (!csrf.ok) return jsonResponse({ ok: false, error: csrf.error }, 403);
      }
    } else {
      // Verify reader authentication for all other routes
      const readerAuth = await requireReaderSession(request, env);
      if (!readerAuth.ok) {
        if (pathname.startsWith("/api/")) {
          return jsonResponse({ ok: false, error: readerAuth.error }, readerAuth.status);
        }
        return htmlResponse(renderLoginPage(), 200);
      }
      // Enforce same-origin CSRF check on cookie-authenticated state-mutating requests
      if (readerAuth.mode === "cookie" && request.method !== "GET" && request.method !== "HEAD") {
        const csrf = assertSameOriginCsrf(request, url);
        if (!csrf.ok) {
          return jsonResponse({ ok: false, error: csrf.error }, 403);
        }
      }
    }

    // Auth-gated static app assets + portraits
    if (
      request.method === "GET" &&
      (pathname.startsWith("/portraits/") || pathname === "/reader-app.js")
    ) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404) {
        return new Response("Asset not found", {
          status: 404,
          headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" },
        });
      }
      const headers = new Headers(assetRes.headers);
      if (pathname === "/reader-app.js") {
        headers.set("Cache-Control", "no-store");
        headers.set("Content-Type", "application/javascript; charset=utf-8");
      } else {
        headers.set("Cache-Control", "private, max-age=86400");
      }
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Frame-Options", "DENY");
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }

    // Serve SPA shell for authenticated users
    if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return htmlResponse(renderReaderApp(), 200);
    }

    // Public-ish collab config (still behind auth)
    if (pathname === "/api/config" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        siteName: env.SITE_NAME || "墨韵书阁",
        grokbotAgentId: env.GROKBOT_AGENT_ID || "",
        assistantWebhookConfigured: Boolean(env.ASSISTANT_WEBHOOK_URL),
        assistantWebhookAuthConfigured: Boolean((env.ASSISTANT_WEBHOOK_AUTH || "").trim()),
        feedbackWebhookConfigured: Boolean(env.FEEDBACK_WEBHOOK_URL || env.ASSISTANT_WEBHOOK_URL),
        feedbackWebhookAuthConfigured: Boolean((env.FEEDBACK_WEBHOOK_AUTH || env.ASSISTANT_WEBHOOK_AUTH || "").trim()),
        features: {
          sendChapterToBot: true,
          writingStatus: true,
          outlineFeedback: true,
          assistantChat: true,
          cloudBookmarks: true,
          intimacyStatus: true,
        },
        collabRules: COLLAB_RULES,
      });
    }

    // List all books (+ optional writing status join via separate map)
    if (pathname === "/api/books" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT id, title, subtitle, author, genre, platform, status, target_chapters,
                word_count, chapter_count, latest_chapter_num, latest_chapter_title,
                cover_color, tags_json, summary, created_at, updated_at
         FROM books
         ORDER BY updated_at DESC`
      ).all();
      const statusRes = await env.DB.prepare(
        `SELECT book_id, last_chapter, writing_chapter, stage, model, reasoning, state, detail, updated_at
         FROM writing_status`
      ).all();
      const statusMap: Record<string, unknown> = {};
      for (const row of statusRes.results || []) {
        const r = row as Record<string, unknown>;
        statusMap[String(r.book_id)] = r;
      }
      const books = (results || []).map((b) => {
        const row = b as Record<string, unknown>;
        return { ...row, writing_status: statusMap[String(row.id)] || null };
      });
      return jsonResponse({ ok: true, books });
    }

    // Global writing status
    if (pathname === "/api/writing-status" && request.method === "GET") {
      const bookId = url.searchParams.get("book_id") || url.searchParams.get("bookId");
      if (bookId) {
        const row = await env.DB.prepare(`SELECT * FROM writing_status WHERE book_id = ?1`)
          .bind(bookId)
          .first();
        return jsonResponse({ ok: true, status: row || null });
      }
      const { results } = await env.DB.prepare(`SELECT * FROM writing_status ORDER BY updated_at DESC`).all();
      return jsonResponse({ ok: true, statuses: results || [] });
    }

    // Single book details + chapters list + roles + writing status
    if (bookMatch && request.method === "GET") {
      const bookId = safeDecodeParam(bookMatch[1]);
      if (!bookId) return jsonResponse({ ok: false, error: "无效的书籍 ID 编码" }, 400);
      const book = await env.DB.prepare(`SELECT * FROM books WHERE id = ?1`).bind(bookId).first();
      if (!book) {
        return jsonResponse({ ok: false, error: "未找到该书籍" }, 404);
      }
      const [chaptersRes, rolesRes, ws] = await Promise.all([
        env.DB.prepare(
          `SELECT book_id, chapter_num, volume_num, volume_title, title, status, word_count, summary, created_at, updated_at
           FROM chapters WHERE book_id = ?1 ORDER BY chapter_num ASC`
        )
          .bind(bookId)
          .all(),
        env.DB.prepare(
          `SELECT book_id, name, category, role_tag, content, sort_order, updated_at
           FROM roles WHERE book_id = ?1 ORDER BY sort_order ASC, name ASC`
        )
          .bind(bookId)
          .all(),
        env.DB.prepare(`SELECT * FROM writing_status WHERE book_id = ?1`).bind(bookId).first(),
      ]);
      return jsonResponse({
        ok: true,
        book,
        chapters: chaptersRes.results || [],
        roles: rolesRes.results || [],
        writing_status: ws || null,
      });
    }

    // Delete a book
    if (bookMatch && request.method === "DELETE") {
      const bookId = safeDecodeParam(bookMatch[1]);
      if (!bookId) return jsonResponse({ ok: false, error: "无效的书籍 ID 编码" }, 400);
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM chapters WHERE book_id = ?1`).bind(bookId),
        env.DB.prepare(`DELETE FROM roles WHERE book_id = ?1`).bind(bookId),
        env.DB.prepare(`DELETE FROM writing_status WHERE book_id = ?1`).bind(bookId),
        env.DB.prepare(`DELETE FROM feedback_notes WHERE book_id = ?1`).bind(bookId),
        env.DB.prepare(`DELETE FROM reader_bookmarks WHERE book_id = ?1`).bind(bookId),
        env.DB.prepare(`DELETE FROM books WHERE id = ?1`).bind(bookId),
      ]);
      return jsonResponse({ ok: true });
    }

    // Get a single chapter with O(log N) LIMIT 1 prev/next navigation
    const chapMatch = pathname.match(/^\/api\/books\/([^/]+)\/chapters\/(\d+)$/);
    if (chapMatch && request.method === "GET") {
      const bookId = safeDecodeParam(chapMatch[1]);
      if (!bookId) return jsonResponse({ ok: false, error: "无效的书籍 ID 编码" }, 400);
      const chapNum = parseInt(chapMatch[2], 10);
      if (!Number.isInteger(chapNum) || chapNum < 1) {
        return jsonResponse({ ok: false, error: "无效的章节号" }, 400);
      }

      const [book, chapter, prevRow, nextRow] = await Promise.all([
        env.DB.prepare(
          `SELECT id, title, author, genre, status, target_chapters, chapter_count, word_count, updated_at
           FROM books WHERE id = ?1`
        )
          .bind(bookId)
          .first(),
        env.DB.prepare(`SELECT * FROM chapters WHERE book_id = ?1 AND chapter_num = ?2`)
          .bind(bookId, chapNum)
          .first<Record<string, unknown>>(),
        env.DB.prepare(
          `SELECT MAX(chapter_num) AS num FROM chapters WHERE book_id = ?1 AND chapter_num < ?2 LIMIT 1`
        )
          .bind(bookId, chapNum)
          .first<{ num: number | null }>(),
        env.DB.prepare(
          `SELECT MIN(chapter_num) AS num FROM chapters WHERE book_id = ?1 AND chapter_num > ?2 LIMIT 1`
        )
          .bind(bookId, chapNum)
          .first<{ num: number | null }>(),
      ]);

      if (!book || !chapter) {
        return jsonResponse({ ok: false, error: "未找到该章节" }, 404);
      }

      const prev_num = prevRow?.num ?? null;
      const next_num = nextRow?.num ?? null;

      return jsonResponse({
        ok: true,
        book,
        chapter: { ...chapter, prev_num, next_num },
      });
    }

    // --- Sync: writing status ---
    if (pathname === "/api/sync/writing-status" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const bookId = String(body.book_id || body.bookId || "").trim();
      if (!bookId) return jsonResponse({ ok: false, error: "book_id required" }, 400);
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO writing_status (
           book_id, last_chapter, writing_chapter, stage, model, reasoning, state, detail, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(book_id) DO UPDATE SET
           last_chapter = excluded.last_chapter,
           writing_chapter = excluded.writing_chapter,
           stage = excluded.stage,
           model = excluded.model,
           reasoning = excluded.reasoning,
           state = excluded.state,
           detail = excluded.detail,
           updated_at = excluded.updated_at`
      )
        .bind(
          bookId,
          Number(body.last_chapter ?? body.lastChapter ?? 0),
          body.writing_chapter == null && body.writingChapter == null
            ? null
            : Number(body.writing_chapter ?? body.writingChapter),
          String(body.stage || "idle"),
          String(body.model || ""),
          String(body.reasoning || ""),
          String(body.state || "idle"),
          String(body.detail || ""),
          String(body.updated_at || body.updatedAt || now)
        )
        .run();
      return jsonResponse({ ok: true, book_id: bookId });
    }

    // Upsert book metadata, outlines, roles
    if (pathname === "/api/sync/book" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const id = String(body.id || "").trim();
      const title = String(body.title || id).trim();
      if (!id || !title) {
        return jsonResponse({ ok: false, error: "id and title are required" }, 400);
      }
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO books (
           id, title, subtitle, author, genre, platform, status, target_chapters,
           cover_color, tags_json, summary, story_frame, volume_map, pending_hooks,
           style_guide, current_state, chapter_summaries, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           subtitle = excluded.subtitle,
           author = excluded.author,
           genre = excluded.genre,
           platform = excluded.platform,
           status = excluded.status,
           target_chapters = excluded.target_chapters,
           cover_color = excluded.cover_color,
           tags_json = excluded.tags_json,
           summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE books.summary END,
           story_frame = CASE WHEN excluded.story_frame != '' THEN excluded.story_frame ELSE books.story_frame END,
           volume_map = CASE WHEN excluded.volume_map != '' THEN excluded.volume_map ELSE books.volume_map END,
           pending_hooks = CASE WHEN excluded.pending_hooks != '' THEN excluded.pending_hooks ELSE books.pending_hooks END,
           style_guide = CASE WHEN excluded.style_guide != '' THEN excluded.style_guide ELSE books.style_guide END,
           current_state = CASE WHEN excluded.current_state != '' THEN excluded.current_state ELSE books.current_state END,
           chapter_summaries = CASE WHEN excluded.chapter_summaries != '' THEN excluded.chapter_summaries ELSE books.chapter_summaries END,
           updated_at = excluded.updated_at`
      )
        .bind(
          id,
          title,
          String(body.subtitle || ""),
          String(body.author || "AI 写作"),
          String(body.genre || "都市重生"),
          String(body.platform || "番茄小说"),
          String(body.status || "连载中"),
          Number(body.target_chapters || 1000),
          String(body.cover_color || "#8c2d19"),
          typeof body.tags_json === "string" ? body.tags_json : JSON.stringify(body.tags || []),
          String(body.summary || ""),
          String(body.story_frame || ""),
          String(body.volume_map || ""),
          String(body.pending_hooks || ""),
          String(body.style_guide || ""),
          String(body.current_state || ""),
          String(body.chapter_summaries || ""),
          String(body.created_at || now),
          now
        )
        .run();

      // Separate column (migration 0004); only touched when the sync sends it.
      if (typeof body.intimacy_status === "string") {
        await env.DB.prepare(`UPDATE books SET intimacy_status = ?1 WHERE id = ?2`).bind(body.intimacy_status, id).run();
      }

      if (Array.isArray(body.roles)) {
        const stmts: D1PreparedStatement[] = [];
        const keepNames: string[] = [];
        for (let i = 0; i < body.roles.length; i++) {
          const r = body.roles[i] as Record<string, unknown>;
          const name = String(r.name || "").trim();
          if (!name) continue;
          keepNames.push(name);
          stmts.push(
            env.DB.prepare(
              `INSERT INTO roles (book_id, name, category, role_tag, content, sort_order, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
               ON CONFLICT(book_id, name) DO UPDATE SET
                 category = excluded.category,
                 role_tag = excluded.role_tag,
                 content = excluded.content,
                 sort_order = excluded.sort_order,
                 updated_at = excluded.updated_at`
            ).bind(
              id,
              name,
              String(r.category || "主要角色"),
              String(r.role_tag || ""),
              String(r.content || ""),
              Number(r.sort_order ?? i),
              now
            )
          );
        }
        if (keepNames.length > 0) {
          const existing = await env.DB.prepare(`SELECT name FROM roles WHERE book_id = ?1`).bind(id).all<{ name: string }>();
          const keep = new Set(keepNames);
          for (const row of existing.results || []) {
            if (!keep.has(row.name)) {
              stmts.push(env.DB.prepare(`DELETE FROM roles WHERE book_id = ?1 AND name = ?2`).bind(id, row.name));
            }
          }
        } else {
          stmts.push(env.DB.prepare(`DELETE FROM roles WHERE book_id = ?1`).bind(id));
        }
        if (stmts.length > 0) {
          await env.DB.batch(stmts);
        }
      }

      await recalculateBookStats(env.DB, id);
      return jsonResponse({ ok: true, id });
    }

    // Upsert a chapter
    if (pathname === "/api/sync/chapter" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const bookId = String(body.book_id || "").trim();
      const chapterNum = Number(body.chapter_num || 0);
      const title = String(body.title || "").trim();
      if (!bookId || !chapterNum || !title) {
        return jsonResponse({ ok: false, error: "book_id, chapter_num, title required" }, 400);
      }
      const content = String(body.content || "");
      const wordCount = Number(body.word_count || content.replace(/\s+/g, "").length);
      const now = new Date().toISOString();

      const volumeNum = Number(
        body.volume_num || (chapterNum <= 18 ? 1 : chapterNum <= 36 ? 2 : 3)
      );
      const volumeTitle = String(
        body.volume_title ||
          (volumeNum === 1
            ? "第一卷：从泥里爬起来"
            : volumeNum === 2
            ? "第二卷：站住脚，被人看见"
            : "第三卷：掀桌子")
      );

      await env.DB.prepare(
        `INSERT INTO chapters (
           book_id, chapter_num, volume_num, volume_title, title, status,
           word_count, content, intent, plan, summary, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(book_id, chapter_num) DO UPDATE SET
           volume_num = excluded.volume_num,
           volume_title = excluded.volume_title,
           title = excluded.title,
           status = excluded.status,
           word_count = excluded.word_count,
           content = excluded.content,
           intent = CASE WHEN excluded.intent != '' THEN excluded.intent ELSE chapters.intent END,
           plan = CASE WHEN excluded.plan != '' THEN excluded.plan ELSE chapters.plan END,
           summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE chapters.summary END,
           updated_at = excluded.updated_at`
      )
        .bind(
          bookId,
          chapterNum,
          volumeNum,
          volumeTitle,
          title,
          String(body.status || "published"),
          wordCount,
          content,
          String(body.intent || ""),
          String(body.plan || ""),
          String(body.summary || ""),
          String(body.created_at || now),
          now
        )
        .run();

      await recalculateBookStats(env.DB, bookId);
      return jsonResponse({ ok: true, book_id: bookId, chapter_num: chapterNum, word_count: wordCount });
    }

    // --- C: Outline / roles feedback ---
    if (pathname === "/api/feedback" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const bookId = String(body.book_id || body.bookId || "").trim();
      const note = String(body.note || "").trim();
      const targetType = String(body.target_type || body.targetType || "general").trim() || "general";
      const targetRef = String(body.target_ref || body.targetRef || "").trim();
      if (!bookId || !note) {
        return jsonResponse({ ok: false, error: "book_id and note required" }, 400);
      }
      const source = String(body.source || "").trim().slice(0, 40);
      const id = newId("fb");
      const now = new Date().toISOString();

      // Writer tickets: picked up by the local writer between chapters, not by the bot webhook.
      if (WRITER_TICKET_TYPES.has(targetType)) {
        const parsed = parseWriterTicket(targetType, targetRef, note, body);
        if (!parsed.ok) return jsonResponse({ ok: false, error: parsed.error }, 400);
        await env.DB.prepare(
          `INSERT INTO feedback_notes (id, book_id, target_type, target_ref, note, status, created_at, updated_at, payload_json, source)
           VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7, ?8, ?9)`
        )
          .bind(id, bookId, targetType, parsed.targetRef, note, now, now, JSON.stringify(parsed.payload), source)
          .run();
        return jsonResponse({
          ok: true,
          id,
          status: "pending",
          webhook: "not_applicable",
          message:
            targetType === "chapter-fix"
              ? "修订单已入库。本机写作任务会在当前章写完后应用补丁、同步，并回写结果。"
              : "写作指引已入库。本机写作任务会在下一章开写前把它加入写作上下文。",
        });
      }

      await env.DB.prepare(
        `INSERT INTO feedback_notes (id, book_id, target_type, target_ref, note, status, created_at, updated_at, source)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7, ?8)`
      )
        .bind(id, bookId, targetType, targetRef, note, now, now, source)
        .run();

      const webhookPayload = {
        type: "inkos.feedback",
        id,
        bookId,
        targetType,
        targetRef,
        note,
        createdAt: now,
        readerUrl: `https://inkos-novel-reader.zhangbane.workers.dev/#book/${encodeURIComponent(bookId)}/${targetType === "roles" ? "roles" : targetType === "hooks" ? "hooks" : "outline"}`,
      };
      const hook = await fireWebhook(env.FEEDBACK_WEBHOOK_URL || env.ASSISTANT_WEBHOOK_URL, webhookPayload, env.FEEDBACK_WEBHOOK_AUTH || env.ASSISTANT_WEBHOOK_AUTH);
      return jsonResponse({
        ok: true,
        id,
        webhook: hook.skipped ? "not_configured" : hook.ok ? "fired" : "failed",
        webhookError: hook.error || null,
        message: hook.skipped
          ? "已入库。父代理需创建 webhook 例程后，助手才会被自动唤醒。"
          : hook.ok
          ? "已入库并通知助手"
          : "已入库，但 webhook 调用失败",
      });
    }

    if (pathname === "/api/feedback" && request.method === "GET") {
      const bookId = url.searchParams.get("book_id") || "";
      const status = url.searchParams.get("status") || "";
      const targetType = url.searchParams.get("target_type") || "";
      const targetRef = url.searchParams.get("target_ref") || "";
      const feedbackId = url.searchParams.get("id") || "";
      let q = `SELECT * FROM feedback_notes`;
      const clauses: string[] = [];
      const binds: unknown[] = [];
      const filters: Array<[string, string]> = [
        ["book_id", bookId],
        ["status", status],
        ["target_type", targetType],
        ["target_ref", targetRef],
        ["id", feedbackId],
      ];
      for (const [column, value] of filters) {
        if (!value) continue;
        clauses.push(`${column} = ?${binds.length + 1}`);
        binds.push(value);
      }
      if (clauses.length) q += ` WHERE ` + clauses.join(" AND ");
      q += ` ORDER BY created_at DESC LIMIT 100`;
      let stmt = env.DB.prepare(q);
      if (binds.length) stmt = stmt.bind(...binds);
      const { results } = await stmt.all();
      return jsonResponse({ ok: true, feedback: results || [] });
    }

    // Outcome of a feedback ticket, written back by the local writer (or the bot / user).
    if (pathname === "/api/feedback/update" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const id = String(body.id || "").trim();
      const status = String(body.status || "").trim();
      const result = String(body.result || "").trim().slice(0, 2000);
      if (!id || !FEEDBACK_STATUSES.has(status)) {
        return jsonResponse({ ok: false, error: `id and status required; status must be one of ${[...FEEDBACK_STATUSES].join(", ")}` }, 400);
      }
      const row = await env.DB.prepare(`SELECT * FROM feedback_notes WHERE id = ?1`)
        .bind(id)
        .first<Record<string, unknown>>();
      if (!row) return jsonResponse({ ok: false, error: "feedback not found" }, 404);
      const now = new Date().toISOString();
      await env.DB.prepare(`UPDATE feedback_notes SET status = ?1, result = ?2, updated_at = ?3 WHERE id = ?4`)
        .bind(status, result, now, id)
        .run();

      const targetType = String(row.target_type || "");
      const targetRef = String(row.target_ref || "");
      const bookId = String(row.book_id || "");
      let webhook = "not_applicable";
      let webhookError: string | null = null;
      // Tell the bot how a writer ticket ended so it can report back to the user.
      if (WRITER_TICKET_TYPES.has(targetType) && FEEDBACK_FINAL_STATUSES.has(status) && String(row.status || "") !== status) {
        const hook = await fireWebhook(
          env.FEEDBACK_WEBHOOK_URL || env.ASSISTANT_WEBHOOK_URL,
          {
            type: "inkos.feedback.result",
            id,
            bookId,
            targetType,
            targetRef,
            status,
            result,
            note: String(row.note || ""),
            updatedAt: now,
            readerUrl:
              targetType === "chapter-fix"
                ? `https://inkos-novel-reader.zhangbane.workers.dev/#read/${encodeURIComponent(bookId)}/${targetRef}`
                : `https://inkos-novel-reader.zhangbane.workers.dev/#book/${encodeURIComponent(bookId)}/outline`,
          },
          env.FEEDBACK_WEBHOOK_AUTH || env.ASSISTANT_WEBHOOK_AUTH
        );
        webhook = hook.skipped ? "not_configured" : hook.ok ? "fired" : "failed";
        webhookError = hook.error || null;
      }
      return jsonResponse({ ok: true, id, status, webhook, webhookError });
    }

    // Assistant replies (bot / sync token can POST)
    if (pathname === "/api/assistant/reply" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const content = String(body.content || "").trim();
      const threadId = String(body.thread_id || body.threadId || "default");
      const bookId = body.book_id != null || body.bookId != null ? String(body.book_id || body.bookId) : null;
      if (!content) return jsonResponse({ ok: false, error: "content required" }, 400);
      const id = newId("am");
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO assistant_messages (id, thread_id, book_id, role, content, meta_json, created_at)
         VALUES (?1, ?2, ?3, 'assistant', ?4, ?5, ?6)`
      )
        .bind(id, threadId, bookId, content, JSON.stringify(body.meta || {}), now)
        .run();
      await env.DB.prepare(
        `INSERT INTO assistant_threads (id, book_id, title, updated_at) VALUES (?1, ?2, '墨韵助手', ?3)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, book_id = COALESCE(excluded.book_id, assistant_threads.book_id)`
      )
        .bind(threadId, bookId, now)
        .run();
      return jsonResponse({ ok: true, id });
    }

    // --- D: In-site assistant chat ---
    if (pathname === "/api/assistant/message" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const content = String(body.content || "").trim();
      const threadId = String(body.thread_id || body.threadId || "default");
      const bookId = body.book_id != null || body.bookId != null ? String(body.book_id || body.bookId) : null;
      if (!content) return jsonResponse({ ok: false, error: "content required" }, 400);
      const id = newId("am");
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO assistant_messages (id, thread_id, book_id, role, content, meta_json, created_at)
         VALUES (?1, ?2, ?3, 'user', ?4, ?5, ?6)`
      )
        .bind(id, threadId, bookId, content, JSON.stringify(body.meta || {}), now)
        .run();
      await env.DB.prepare(
        `INSERT INTO assistant_threads (id, book_id, title, updated_at) VALUES (?1, ?2, '墨韵助手', ?3)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, book_id = COALESCE(excluded.book_id, assistant_threads.book_id)`
      )
        .bind(threadId, bookId, now)
        .run();

      const hook = await fireWebhook(
        env.ASSISTANT_WEBHOOK_URL,
        {
          type: "inkos.assistant.message",
          messageId: id,
          threadId,
          bookId,
          content,
          createdAt: now,
          replyEndpoint: "/api/assistant/reply",
          readerUrl: bookId
            ? `https://inkos-novel-reader.zhangbane.workers.dev/#book/${encodeURIComponent(bookId)}/chapters`
            : "https://inkos-novel-reader.zhangbane.workers.dev/",
        },
        env.ASSISTANT_WEBHOOK_AUTH
      );

      const webhookState = hook.skipped ? "not_configured" : hook.ok ? "fired" : "failed";
      const waitText = hook.skipped
        ? "已收到。助手 webhook 未配置，消息已入库但不会自动唤醒 Grok Bot。"
        : hook.ok
        ? "已收到，正在等待 Grok Bot 助手回复…"
        : `已收到并入库，但唤醒助手失败（${hook.error || "webhook failed"}）。请检查 Authorization。`;

      // Placeholder / delivery-status system note (client also shows UX)
      const waitId = newId("am");
      await env.DB.prepare(
        `INSERT INTO assistant_messages (id, thread_id, book_id, role, content, meta_json, created_at)
         VALUES (?1, ?2, ?3, 'system', ?4, ?5, ?6)`
      )
        .bind(
          waitId,
          threadId,
          bookId,
          waitText,
          JSON.stringify({
            waiting: true,
            for: id,
            webhook: webhookState,
            webhookStatus: hook.status ?? null,
            webhookError: hook.error || null,
          }),
          now
        )
        .run();

      // Also stamp delivery result onto the user message meta for later inspection.
      await env.DB.prepare(`UPDATE assistant_messages SET meta_json = ?1 WHERE id = ?2`)
        .bind(
          JSON.stringify({
            webhook: webhookState,
            webhookStatus: hook.status ?? null,
            webhookError: hook.error || null,
          }),
          id
        )
        .run();

      return jsonResponse({
        ok: true,
        id,
        threadId,
        webhook: webhookState,
        webhookStatus: hook.status ?? null,
        webhookError: hook.error || null,
        status: "waiting_assistant",
      });
    }

    if (pathname === "/api/assistant/thread" && request.method === "GET") {
      const threadId = url.searchParams.get("thread_id") || url.searchParams.get("threadId") || "default";
      const after = url.searchParams.get("after") || "";
      let q = `SELECT * FROM assistant_messages WHERE thread_id = ?1`;
      const binds: unknown[] = [threadId];
      if (after) {
        q += ` AND created_at > ?2`;
        binds.push(after);
      }
      q += ` ORDER BY created_at ASC LIMIT 200`;
      const { results } = await env.DB.prepare(q).bind(...binds).all();
      return jsonResponse({ ok: true, threadId, messages: results || [] });
    }

    // --- Bookmarks cloud sync (best-effort) ---
    if (pathname === "/api/bookmarks" && request.method === "GET") {
      const bookId = url.searchParams.get("book_id") || "";
      if (!bookId) return jsonResponse({ ok: false, error: "book_id required" }, 400);
      const { results } = await env.DB.prepare(
        `SELECT * FROM reader_bookmarks WHERE book_id = ?1 ORDER BY created_at DESC LIMIT 200`
      )
        .bind(bookId)
        .all();
      const last = await env.DB.prepare(`SELECT * FROM bookmarks WHERE book_id = ?1`).bind(bookId).first();
      return jsonResponse({ ok: true, bookmarks: results || [], lastPos: last || null });
    }

    if (pathname === "/api/bookmarks" && request.method === "POST") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const bookId = String(body.book_id || body.bookId || "").trim();
      if (!bookId) return jsonResponse({ ok: false, error: "book_id required" }, 400);
      const now = new Date().toISOString();
      const list = Array.isArray(body.bookmarks) ? body.bookmarks : null;
      if (list) {
        // Replace-all sync for this book (local is source of truth when pushing)
        await env.DB.prepare(`DELETE FROM reader_bookmarks WHERE book_id = ?1`).bind(bookId).run();
        const stmts: D1PreparedStatement[] = [];
        for (const raw of list.slice(0, 200)) {
          const bm = raw as Record<string, unknown>;
          const id = String(bm.id || newId("bm"));
          stmts.push(
            env.DB.prepare(
              `INSERT INTO reader_bookmarks (id, book_id, chapter_num, title, percent, snippet, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
            ).bind(
              id,
              bookId,
              Number(bm.chapterNum ?? bm.chapter_num ?? 1),
              String(bm.title || ""),
              Number(bm.percent || 0),
              String(bm.snippet || ""),
              String(bm.createdAt || bm.created_at || now),
              now
            )
          );
        }
        if (stmts.length) await env.DB.batch(stmts);
      } else if (body.bookmark) {
        const bm = body.bookmark as Record<string, unknown>;
        const id = String(bm.id || newId("bm"));
        await env.DB.prepare(
          `INSERT INTO reader_bookmarks (id, book_id, chapter_num, title, percent, snippet, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
           ON CONFLICT(id) DO UPDATE SET
             chapter_num = excluded.chapter_num,
             title = excluded.title,
             percent = excluded.percent,
             snippet = excluded.snippet,
             updated_at = excluded.updated_at`
        )
          .bind(
            id,
            bookId,
            Number(bm.chapterNum ?? bm.chapter_num ?? 1),
            String(bm.title || ""),
            Number(bm.percent || 0),
            String(bm.snippet || ""),
            String(bm.createdAt || now),
            now
          )
          .run();
      }
      if (body.lastPos) {
        const lp = body.lastPos as Record<string, unknown>;
        await env.DB.prepare(
          `INSERT INTO bookmarks (book_id, chapter_num, scroll_pct, updated_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(book_id) DO UPDATE SET
             chapter_num = excluded.chapter_num,
             scroll_pct = excluded.scroll_pct,
             updated_at = excluded.updated_at`
        )
          .bind(bookId, Number(lp.chapterNum ?? lp.chapter_num ?? 1), Number(lp.percent ?? lp.scroll_pct ?? 0), now)
          .run();
      }
      return jsonResponse({ ok: true });
    }

    if (pathname === "/api/bookmarks" && request.method === "DELETE") {
      const parsedBody = await readJsonObject(request);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ ok: false, error: "id required" }, 400);
      await env.DB.prepare(`DELETE FROM reader_bookmarks WHERE id = ?1`).bind(id).run();
      return jsonResponse({ ok: true });
    }

    return htmlResponse(renderReaderApp(), 200);
}
