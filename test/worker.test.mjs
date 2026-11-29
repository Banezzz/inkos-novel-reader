import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let worker;
let resetLoginRateLimitsForTests;

before(async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, "src/index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
  });
  const code = result.outputFiles[0].text;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  worker = mod.default;
  resetLoginRateLimitsForTests = mod.resetLoginRateLimitsForTests;
});

function createD1Mock() {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = path.join(ROOT, "migrations");
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  const queries = [];
  function makeStatement(sql, bound = []) {
    const normalizedSql = sql.replace(/\?(\d+)/g, "?");
    return {
      sql,
      bound,
      bind(...args) {
        return makeStatement(sql, args);
      },
      async first() {
        queries.push(sql);
        const row = sqlite.prepare(normalizedSql).get(...bound);
        return row ?? null;
      },
      async all() {
        queries.push(sql);
        const results = sqlite.prepare(normalizedSql).all(...bound);
        return { results };
      },
      async run() {
        queries.push(sql);
        const info = sqlite.prepare(normalizedSql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  }

  return {
    sqlite,
    queries,
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const stmt of stmts) {
        out.push(await stmt.run());
      }
      return out;
    },
  };
}

function createEnv(overrides = {}) {
  const db = createD1Mock();
  return {
    DB: db,
    ASSETS: {
      async fetch() {
        return new Response("/* css */", { status: 200 });
      },
    },
    READER_PASSWORD: "reader-secret-password",
    SESSION_SECRET: "hmac-session-secret-key",
    SYNC_TOKEN: "writer-sync-secret-token",
    ...overrides,
  };
}

async function loginAsReader(env, ip = "203.0.113.5") {
  const res = await worker.fetch(
    new Request("https://reader.example.com/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://reader.example.com",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({ password: env.READER_PASSWORD }),
    }),
    env,
    {}
  );
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") || "";
  return setCookie.split(";")[0];
}

describe("inkos-novel-reader security & SQL hardening", () => {
  beforeEach(() => {
    resetLoginRateLimitsForTests();
  });

  it("blocks reader session cookies and Bearer READER_PASSWORD from sync/destructive endpoints", async () => {
    const env = createEnv();

    // Seed a book via valid Bearer SYNC_TOKEN
    const syncBookRes = await worker.fetch(
      new Request("https://reader.example.com/api/sync/book", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.SYNC_TOKEN}`,
        },
        body: JSON.stringify({ id: "book-1", title: "测试书目" }),
      }),
      env,
      {}
    );
    assert.equal(syncBookRes.status, 200);

    // Bearer READER_PASSWORD fallback must be rejected (401)
    const fallbackSyncRes = await worker.fetch(
      new Request("https://reader.example.com/api/sync/chapter", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.READER_PASSWORD}`,
        },
        body: JSON.stringify({ book_id: "book-1", chapter_num: 1, title: "第一章", content: "正文" }),
      }),
      env,
      {}
    );
    assert.equal(fallbackSyncRes.status, 401);

    // Reader cookie can read books, but CANNOT delete books, overwrite chapters, update feedback, or post bot replies
    const cookie = await loginAsReader(env);

    const listBooks = await worker.fetch(
      new Request("https://reader.example.com/api/books", { headers: { Cookie: cookie } }),
      env,
      {}
    );
    assert.equal(listBooks.status, 200);

    for (const [method, endpoint] of [
      ["DELETE", "/api/books/book-1"],
      ["POST", "/api/sync/book"],
      ["POST", "/api/sync/chapter"],
      ["POST", "/api/sync/writing-status"],
      ["POST", "/api/feedback/update"],
      ["POST", "/api/assistant/reply"],
    ]) {
      const forbidden = await worker.fetch(
        new Request(`https://reader.example.com${endpoint}`, {
          method,
          headers: {
            Cookie: cookie,
            Origin: "https://reader.example.com",
            "Content-Type": "application/json",
          },
          body: method === "POST" ? JSON.stringify({ id: "book-1" }) : undefined,
        }),
        env,
        {}
      );
      assert.equal(forbidden.status, 403, `Expected 403 on ${method} ${endpoint}`);
    }

    // Valid Bearer SYNC_TOKEN can delete the book
    const allowedDelete = await worker.fetch(
      new Request("https://reader.example.com/api/books/book-1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${env.SYNC_TOKEN}` },
      }),
      env,
      {}
    );
    assert.equal(allowedDelete.status, 200);
  });

  it("enforces D1 + isolate brute-force rate limiting on POST /api/login", async () => {
    const env = createEnv();
    const attackerIp = "198.51.100.88";

    for (let i = 0; i < 4; i++) {
      const res = await worker.fetch(
        new Request("https://reader.example.com/api/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://reader.example.com",
            "CF-Connecting-IP": attackerIp,
          },
          body: JSON.stringify({ password: "wrong-password" }),
        }),
        env,
        {}
      );
      assert.equal(res.status, 401);
    }

    // 5th failure triggers 429 lockout
    const fifth = await worker.fetch(
      new Request("https://reader.example.com/api/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://reader.example.com",
          "CF-Connecting-IP": attackerIp,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      }),
      env,
      {}
    );
    assert.equal(fifth.status, 429);
    assert.ok(fifth.headers.get("retry-after"));

    // Simulate a fresh Worker isolate: D1 lockout still blocks even with the right password!
    resetLoginRateLimitsForTests();
    const sixth = await worker.fetch(
      new Request("https://reader.example.com/api/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://reader.example.com",
          "CF-Connecting-IP": attackerIp,
        },
        body: JSON.stringify({ password: env.READER_PASSWORD }),
      }),
      env,
      {}
    );
    assert.equal(sixth.status, 429);
  });

  it("enforces Origin CSRF checks, CSP/security headers, and 400 on malformed JSON or URI encoding", async () => {
    const env = createEnv();
    const cookie = await loginAsReader(env);

    // Security headers on HTML shell
    const homeRes = await worker.fetch(
      new Request("https://reader.example.com/", { headers: { Cookie: cookie } }),
      env,
      {}
    );
    assert.equal(homeRes.status, 200);
    assert.equal(homeRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(homeRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(homeRes.headers.get("x-frame-options"), "DENY");
    assert.match(homeRes.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

    // Cross-origin cookie POST blocked with 403
    const csrfRes = await worker.fetch(
      new Request("https://reader.example.com/api/feedback", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "https://evil.example.org",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ book_id: "b1", note: "csrf" }),
      }),
      env,
      {}
    );
    assert.equal(csrfRes.status, 403);

    // Malformed JSON returns 400 instead of 1101 crash
    const badJson = await worker.fetch(
      new Request("https://reader.example.com/api/bookmarks", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "https://reader.example.com",
          "Content-Type": "application/json",
        },
        body: "{broken-json",
      }),
      env,
      {}
    );
    assert.equal(badJson.status, 400);

    // Malformed percent-encoding returns 400 instead of URIError 1101 crash
    const badUri = await worker.fetch(
      new Request("https://reader.example.com/api/books/%E0%A4%A", {
        headers: { Cookie: cookie },
      }),
      env,
      {}
    );
    assert.equal(badUri.status, 400);
  });

  it("uses LIMIT 1 MAX/MIN SQL queries instead of a full chapter scan for prev_num/next_num", async () => {
    const env = createEnv();
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.SYNC_TOKEN}`,
    };

    await worker.fetch(
      new Request("https://reader.example.com/api/sync/book", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: "book-nav", title: "导航测试" }),
      }),
      env,
      {}
    );

    for (const num of [1, 5, 10]) {
      await worker.fetch(
        new Request("https://reader.example.com/api/sync/chapter", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            book_id: "book-nav",
            chapter_num: num,
            title: `第${num}章`,
            content: `正文内容 ${num}`,
          }),
        }),
        env,
        {}
      );
    }

    env.DB.queries.length = 0;
    const midRes = await worker.fetch(
      new Request("https://reader.example.com/api/books/book-nav/chapters/5", {
        headers: { Authorization: `Bearer ${env.SYNC_TOKEN}` },
      }),
      env,
      {}
    );
    assert.equal(midRes.status, 200);
    const midData = await midRes.json();
    assert.equal(midData.chapter.prev_num, 1);
    assert.equal(midData.chapter.next_num, 10);
    assert.equal(midData.allChapters, undefined);
    assert.ok(env.DB.queries.some((q) => q.includes("MAX(chapter_num)") && q.includes("LIMIT 1")));
    assert.ok(env.DB.queries.some((q) => q.includes("MIN(chapter_num)") && q.includes("LIMIT 1")));
    assert.ok(!env.DB.queries.some((q) => q.includes("ORDER BY chapter_num ASC")));
  });
});
