#!/usr/bin/env node
/**
 * Incremental InkOS → 墨韵书阁 sync.
 *
 * Default behavior (safe for D1):
 *   - Persist chapter/book hashes to .sync-state.json
 *   - Only POST /api/sync/chapter for NEW or CHANGED chapters
 *   - Do NOT call /api/sync/book unless --book-meta is set
 *   - Do NOT re-upload all chapters on cold start (seed local hashes instead)
 *
 * Flags:
 *   --watch          poll for new/changed chapters
 *   --book-meta      also upsert book metadata/roles when that signature changes
 *   --full           force re-upload every chapter (DANGEROUS for D1 — opt-in only)
 *   --seed-only      write sync state from local files without any API calls
 *
 * Env:
 *   INKOS_BOOKS_DIR, INKOS_READER_URL, INKOS_SYNC_TOKEN
 *   INKOS_SYNC_WATCH_MS   watch interval (default 600000 = 10 minutes)
 *   INKOS_SYNC_STATE      path to state file
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname);
const GUARD_PATH = process.env.INKOS_QUALITY_GUARD || path.resolve(SCRIPT_DIR, "../../longcheng-novel/chapter-quality-guard.mjs");
const { inspectChapter } = await import(pathToFileURL(GUARD_PATH).href);

const BOOKS_ROOT = process.env.INKOS_BOOKS_DIR || path.resolve(SCRIPT_DIR, "../../longcheng-novel/books");
const API_BASE = (process.env.INKOS_READER_URL || "https://inkos-novel-reader.zhangbane.workers.dev").replace(/\/+$/, "");
const SYNC_TOKEN = process.env.INKOS_SYNC_TOKEN || process.env.READER_PASSWORD || "";
const STATE_PATH = process.env.INKOS_SYNC_STATE || path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".sync-state.json");
const WATCH_MS = Math.max(60_000, Number(process.env.INKOS_SYNC_WATCH_MS || 600_000)); // default 10 min, min 1 min

const argv = new Set(process.argv.slice(2));
const isWatch = argv.has("--watch");
const wantBookMeta = argv.has("--book-meta");
const forceFull = argv.has("--full");
const seedOnly = argv.has("--seed-only");

// Per-book volume map: story/outline/volumes.json  [{num,title,start,end}]
const CN_NUMS = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
function loadBookVolumes(storyDir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(storyDir, "outline", "volumes.json"), "utf8"));
    if (Array.isArray(v) && v.length) return v;
  } catch {}
  return null;
}
function getVolumeInfo(chapNum, volumes) {
  if (volumes) {
    const hit = volumes.find((v) => chapNum >= v.start && chapNum <= v.end) || volumes[volumes.length - 1];
    return { volumeNum: hit.num, volumeTitle: hit.title };
  }
  const volumeNum = Math.min(10, Math.max(1, Math.ceil(chapNum / 100)));
  return { volumeNum, volumeTitle: `第${CN_NUMS[volumeNum - 1]}卷` };
}
function loadReaderMeta(storyDir) {
  try { return JSON.parse(fs.readFileSync(path.join(storyDir, "reader_meta.json"), "utf8")); } catch { return {}; }
}

function readIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8");
  } catch {}
  return "";
}

function sha1(text) {
  return crypto.createHash("sha1").update(text).digest("hex");
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
      return normalizeState(raw);
    }
  } catch (err) {
    console.warn(`[sync] WARN: could not read state ${STATE_PATH}: ${err.message}`);
  }
  return { version: 2, books: {}, updatedAt: null };
}

/** Support both v1 flat `{chapters:{"book#1":hash}}` and nested `{books:{id:{chapters:{"1":hash}}}}`. */
function normalizeState(raw) {
  const state = { version: 2, books: {}, updatedAt: raw?.updatedAt || null };
  if (raw?.books && typeof raw.books === "object") {
    for (const [bookId, entry] of Object.entries(raw.books)) {
      if (!entry || typeof entry !== "object") continue;
      // Nested form already
      if (entry.chapters && typeof entry.chapters === "object" && !Array.isArray(entry.chapters)) {
        const chapters = {};
        for (const [k, v] of Object.entries(entry.chapters)) chapters[String(k)] = v;
        state.books[bookId] = {
          chapters,
          bookMetaHash: entry.bookMetaHash || entry.metaHash || null,
          lastChapterNum: entry.lastChapterNum || 0,
          seeded: !!entry.seeded,
        };
        continue;
      }
      // Unexpected shape — start empty for this book
      state.books[bookId] = { chapters: {}, bookMetaHash: null, lastChapterNum: 0, seeded: false };
    }
  }
  // Migrate flat v1 chapters map if present
  if (raw?.chapters && typeof raw.chapters === "object") {
    for (const [key, hash] of Object.entries(raw.chapters)) {
      const m = String(key).match(/^(.*)#(\d+)$/);
      if (!m) continue;
      const bookId = m[1];
      const num = m[2];
      if (!state.books[bookId]) state.books[bookId] = { chapters: {}, bookMetaHash: null, lastChapterNum: 0, seeded: false };
      state.books[bookId].chapters[num] = hash;
    }
  }
  return state;
}

function ensureBookState(state, bookId) {
  if (!state.books[bookId]) {
    state.books[bookId] = { chapters: {}, bookMetaHash: null, lastChapterNum: 0, seeded: false };
  } else if (!state.books[bookId].chapters) {
    state.books[bookId].chapters = {};
  }
  return state.books[bookId];
}

function getChapterHash(state, bookId, chapNum) {
  return ensureBookState(state, bookId).chapters[String(chapNum)];
}

function setChapterHash(state, bookId, chapNum, hash) {
  const b = ensureBookState(state, bookId);
  b.chapters[String(chapNum)] = hash;
  const n = Number(chapNum);
  if (Number.isFinite(n) && n > (b.lastChapterNum || 0)) b.lastChapterNum = n;
}

function saveState(state) {
  state.updatedAt = new Date().toISOString();
  state.version = 2;
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, STATE_PATH);
}

async function postJson(endpoint, payload) {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SYNC_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status} on ${endpoint}: ${text.slice(0, 500)}`);
  }
  return res.json();
}

const V1_HEROINE_NAMES = new Set([
  "陈婉柔", "沈幼楚", "唐诗韵", "苏清颜", "柳如烟",
  "周曼丽", "林小鹿", "苏晚吟", "何清荷", "梁诗茵", "林微澜",
]);
const V2_HEROINE_NAMES = new Set([
  "林薇薇", "楚凌薇", "姜桃", "许清浅", "温知夏",
  "温知暖", "方雅楠", "赵灵儿", "罗玉娇", "罗敷（罗玉娇）", "陈朵朵", "许南枝",
]);
const V3_HEROINE_NAMES = new Set([
  "夏星眠", "孟南枝", "阮软", "叶知秋", "乔晚星",
  "宋明月", "唐果果", "苏浅沫", "韩冰", "白小纯", "顾倾歌",
]);
const CN_VOL_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const CN_VOL_LABEL = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

function deriveRoleTag(name, content) {
  const explicit = (content.match(/角色标签[：:]\s*([^\n]+)/) || [])[1];
  if (explicit) return explicit.replace(/[*`]/g, "").trim();
  if (content.includes("男主角")) return "男主角";
  if (content.includes("反派")) return "反派";
  const m = content.match(/第([一二三四五六七八九十])卷/);
  if (m && CN_VOL_NUM[m[1]]) return `第${CN_VOL_LABEL[CN_VOL_NUM[m[1]]]}卷女主`;
  if (V1_HEROINE_NAMES.has(name) || content.includes("第一卷")) return "第一卷女主";
  if (V2_HEROINE_NAMES.has(name) || content.includes("第二卷")) return "第二卷女主";
  if (V3_HEROINE_NAMES.has(name) || content.includes("第三卷")) return "第三卷女主";
  return "配角";
}

function collectRoles(storyDir) {
  const rolesDir = path.join(storyDir, "roles");
  const roles = [];
  if (!fs.existsSync(rolesDir)) return roles;
  let order = 0;
  for (const cat of ["主要角色", "次要角色"]) {
    const catPath = path.join(rolesDir, cat);
    if (!fs.existsSync(catPath) || !fs.statSync(catPath).isDirectory()) continue;
    for (const file of fs.readdirSync(catPath).sort()) {
      if (!file.endsWith(".md")) continue;
      const name = file.replace(/\.md$/, "");
      const content = readIfExists(path.join(catPath, file));
      const role_tag = deriveRoleTag(name, content);
      const isVillain = role_tag === "反派";
      const isMale = role_tag === "男主角";
      let sort_order;
      if (isMale) sort_order = order++;
      else if (isVillain) sort_order = 900 + order++;
      else if (role_tag.includes("卷女主")) {
        const vm = role_tag.match(/第([一二三四五六七八九十])卷/);
        const vn = vm ? CN_VOL_NUM[vm[1]] : 1;
        sort_order = vn * 10 + (order++ % 10);
      } else sort_order = 50 + order++;
      roles.push({ name, category: cat, role_tag, content, sort_order });
    }
  }
  return roles;
}

function chapterSignature({ content, intent, plan, volumeTitle, title, status, wordCount }) {
  return sha1([content, intent, plan, volumeTitle, title, status, String(wordCount)].join("\n\u0001\n"));
}

function bookSignature(payload) {
  // Hash metadata without dumping full role bodies into the signature string repeatedly.
  const roleDigest = payload.roles
    .map((r) => `${r.name}:${sha1(r.content).slice(0, 12)}`)
    .join(",");
  return sha1(
    JSON.stringify({
      title: payload.title,
      tc: payload.target_chapters,
      sf: sha1(payload.story_frame || ""),
      vm: sha1(payload.volume_map || ""),
      ph: sha1(payload.pending_hooks || ""),
      sg: sha1(payload.style_guide || ""),
      cs: sha1(payload.current_state || ""),
      csum: sha1(payload.chapter_summaries || ""),
      // Header fields and the intimacy line must resync when they change too.
      head: [payload.author, payload.status, payload.genre, payload.platform, payload.subtitle, payload.summary].join("|"),
      // Only the counts matter; updatedAt alone should not trigger a resync.
      is: (() => { try { const s = JSON.parse(payload.intimacy_status || "{}"); return [s.applied, s.detail, s.state].join("|"); } catch { return payload.intimacy_status || ""; } })(),
      roles: roleDigest,
    })
  );
}

function listLocalChapters(bookPath, storyDir) {
  const volumes = loadBookVolumes(storyDir);
  const chaptersDir = path.join(bookPath, "chapters");
  const runtimeDir = path.join(storyDir, "runtime");
  if (!fs.existsSync(chaptersDir)) return [];

  let indexList = [];
  try {
    const idxRaw = readIfExists(path.join(chaptersDir, "index.json"));
    if (idxRaw) indexList = JSON.parse(idxRaw);
  } catch {}
  const indexByNum = new Map(indexList.map((item) => [Number(item.number), item]));

  const out = [];
  for (const file of fs.readdirSync(chaptersDir).filter((f) => f.endsWith(".md")).sort()) {
    const match = file.match(/^0*(\d+)_(.+)\.md$/);
    if (!match) continue;
    const chapNum = parseInt(match[1], 10);
    const fileTitle = match[2];
    const content = readIfExists(path.join(chaptersDir, file));
    if (!content.trim()) continue;
    const padNum = String(chapNum).padStart(4, "0");
    const intent = readIfExists(path.join(runtimeDir, `chapter-${padNum}.intent.md`));
    const plan = readIfExists(path.join(runtimeDir, `chapter-${padNum}.plan.md`));
    const { volumeNum, volumeTitle } = getVolumeInfo(chapNum, volumes);
    const idxMeta = indexByNum.get(chapNum) || {};
    const title = idxMeta.title || fileTitle;
    const status = idxMeta.status || "published";
    const word_count = idxMeta.wordCount || content.replace(/\s+/g, "").length;
    // Shell-chapter guard (2026-10-30): never upload checklist-only / ultra-short / placeholder-title chapters.
    const qc = inspectChapter(content, { number: chapNum, title });
    if (qc.reasons.some((r) => r.startsWith("prose ") || r.startsWith("placeholder"))) {
      console.warn(`[sync] SKIP shell chapter ${chapNum}「${title}」: ${qc.reasons.join("; ")}`);
      continue;
    }
    const sig = chapterSignature({ content, intent, plan, volumeTitle, title, status, wordCount: word_count });
    out.push({
      chapNum,
      volumeNum,
      volumeTitle,
      title,
      status,
      word_count,
      content,
      intent,
      plan,
      created_at: idxMeta.createdAt || new Date().toISOString(),
      sig,
    });
  }
  return out;
}

async function syncAllBooks(state, { force = false, syncBookMeta = false, seedOnly = false } = {}) {
  if (!fs.existsSync(BOOKS_ROOT)) return { uploadedChapters: 0, skippedChapters: 0, bookMetaSynced: 0 };

  let uploadedChapters = 0;
  let skippedChapters = 0;
  let bookMetaSynced = 0;
  const bookDirs = fs.readdirSync(BOOKS_ROOT);

  for (const dirName of bookDirs) {
    const bookPath = path.join(BOOKS_ROOT, dirName);
    if (!fs.statSync(bookPath).isDirectory()) continue;
    const bookJsonPath = path.join(bookPath, "book.json");
    if (!fs.existsSync(bookJsonPath)) continue;

    let bookMeta = {};
    try {
      bookMeta = JSON.parse(fs.readFileSync(bookJsonPath, "utf8"));
    } catch {
      continue;
    }

    const bookId = bookMeta.id || dirName;
    const storyDir = path.join(bookPath, "story");
    const chapters = listLocalChapters(bookPath, storyDir);

    // First-run bootstrap: if we have local chapters but no persisted chapter hashes for
    // this book, assume they are already online (book was previously full-synced) and
    // seed state WITHOUT uploading — prevents re-pushing 153+ chapters and burning D1.
    const bookState = ensureBookState(state, bookId);
    const knownCount = Object.keys(bookState.chapters || {}).length;
    if (!force && knownCount === 0 && chapters.length > 0 && !bookState.bookMetaHash && !bookState.seeded && process.env.INKOS_SYNC_BOOTSTRAP === "1") {
      console.log(
        `[sync] Bootstrapping sync state for ${bookId}: marking ${chapters.length} local chapters as already synced (no upload). Future runs only push new/changed chapters.`
      );
      for (const ch of chapters) setChapterHash(state, bookId, ch.chapNum, ch.sig);
      bookState.seeded = true;
      saveState(state);
    }

    if (syncBookMeta) {
      const storyFrame = readIfExists(path.join(storyDir, "outline", "story_frame.md"));
      const volumeMap = readIfExists(path.join(storyDir, "outline", "volume_map.md"));
      const pendingHooks = readIfExists(path.join(storyDir, "pending_hooks.md"));
      const styleGuide = readIfExists(path.join(storyDir, "style_guide.md"));
      const currentState = readIfExists(path.join(storyDir, "current_state.md"));
      const chapterSummaries = readIfExists(path.join(storyDir, "chapter_summaries.md"));
      const roles = collectRoles(storyDir);
      const readerMeta = loadReaderMeta(storyDir);
      const payload = {
        id: bookId,
        title: bookMeta.title || bookId,
        subtitle: readerMeta.subtitle || "",
        author: bookMeta.author || "AI 写作",
        genre: bookMeta.genre === "urban" ? "都市重生" : bookMeta.genre || "都市重生",
        platform: bookMeta.platform === "tomato" ? "番茄小说" : bookMeta.platform || "番茄小说",
        status: { active: "连载中", completed: "已完结" }[bookMeta.status] || bookMeta.status || "连载中",
        target_chapters: bookMeta.targetChapters || 1000,
        cover_color: readerMeta.cover_color || "#1f4fa8",
        tags: readerMeta.tags || [],
        summary: readerMeta.summary || "",
        story_frame: storyFrame,
        volume_map: volumeMap,
        pending_hooks: pendingHooks,
        style_guide: styleGuide,
        current_state: currentState,
        chapter_summaries: chapterSummaries,
        intimacy_status: readIfExists(path.join(bookPath, "intimacy-status.json")).trim(),
        created_at: bookMeta.createdAt || new Date().toISOString(),
        roles,
      };
      const bsig = bookSignature(payload);
      const prev = ensureBookState(state, bookId).bookMetaHash;
      if (force || prev !== bsig) {
        if (seedOnly) {
          ensureBookState(state, bookId).bookMetaHash = bsig;
          console.log(`[sync] seed-only: book meta hash recorded for ${payload.title}`);
        } else {
          await postJson("/api/sync/book", payload);
          ensureBookState(state, bookId).bookMetaHash = bsig;
          bookMetaSynced += 1;
          console.log(`[sync] Synced book metadata & ${roles.length} roles for: ${payload.title}`);
        }
        saveState(state);
      } else {
        console.log(`[sync] Book metadata unchanged, skip /api/sync/book for ${bookId}`);
      }
    }

    // Live writing telemetry (tiny JSON; safe to push every watch tick when changed)
    try {
      const wsPath = path.join(bookPath, "writing-status.json");
      if (fs.existsSync(wsPath)) {
        const wsRaw = fs.readFileSync(wsPath, "utf8");
        const wsHash = sha1(wsRaw);
        const prevWs = ensureBookState(state, bookId).writingStatusHash;
        if (force || prevWs !== wsHash) {
          let ws;
          try { ws = JSON.parse(wsRaw); } catch { ws = null; }
          if (ws && !seedOnly) {
            await postJson("/api/sync/writing-status", {
              book_id: bookId,
              last_chapter: ws.lastChapter ?? ws.last_chapter ?? 0,
              writing_chapter: ws.writingChapter ?? ws.writing_chapter ?? null,
              stage: ws.stage || "idle",
              model: ws.model || "",
              reasoning: ws.reasoning || "",
              state: ws.state || "idle",
              detail: ws.detail || "",
              updated_at: ws.updatedAt || ws.updated_at || new Date().toISOString(),
            });
            ensureBookState(state, bookId).writingStatusHash = wsHash;
            console.log(`[sync] writing-status ${bookId}: ${ws.state}/${ws.stage} ch=${ws.writingChapter || "-"}`);
            saveState(state);
          } else if (seedOnly) {
            ensureBookState(state, bookId).writingStatusHash = wsHash;
          }
        }
      }
    } catch (err) {
      console.warn(`[sync] writing-status skip for ${bookId}: ${err.message}`);
    }

    for (const ch of chapters) {

      if (!force && getChapterHash(state, bookId, ch.chapNum) === ch.sig) {
        skippedChapters += 1;
        continue;
      }
      if (seedOnly) {
        setChapterHash(state, bookId, ch.chapNum, ch.sig);
        skippedChapters += 1;
        continue;
      }
      await postJson("/api/sync/chapter", {
        book_id: bookId,
        chapter_num: ch.chapNum,
        volume_num: ch.volumeNum,
        volume_title: ch.volumeTitle,
        title: ch.title,
        status: ch.status,
        word_count: ch.word_count,
        content: ch.content,
        intent: ch.intent,
        plan: ch.plan,
        created_at: ch.created_at,
      });
      setChapterHash(state, bookId, ch.chapNum, ch.sig);
      uploadedChapters += 1;
      console.log(`[sync] Synced Chapter ${ch.chapNum} (${ch.volumeTitle}): ${ch.title}`);
      // Persist after each successful chapter so a mid-run failure doesn't re-upload.
      saveState(state);
    }
  }

  saveState(state);
  return { uploadedChapters, skippedChapters, bookMetaSynced };
}

async function main() {
  if (!seedOnly && !SYNC_TOKEN) {
    throw new Error("Please set INKOS_SYNC_TOKEN environment variable");
  }
  if (forceFull) {
    console.warn("[sync] WARNING: --full will re-upload ALL chapters. This burns D1 quota.");
  }

  const state = loadState();
  console.log(
    `[sync] mode=${seedOnly ? "seed-only" : forceFull ? "full" : "incremental"} bookMeta=${wantBookMeta} watch=${isWatch} watchMs=${WATCH_MS} state=${STATE_PATH}`
  );

  const runOnce = async () => {
    const result = await syncAllBooks(state, {
      force: forceFull,
      syncBookMeta: wantBookMeta,
      seedOnly,
    });
    console.log(
      `[sync] done: uploaded=${result.uploadedChapters} skipped=${result.skippedChapters} bookMeta=${result.bookMetaSynced}`
    );
    return result;
  };

  await runOnce();
  if (!isWatch) return;

  console.log(`[watcher] Incremental watch on ${BOOKS_ROOT} every ${Math.round(WATCH_MS / 1000)}s (chapters only${wantBookMeta ? " + book-meta-on-change" : ""})`);
  setInterval(async () => {
    try {
      await runOnce();
    } catch (err) {
      console.error("[watcher] sync error:", err.message);
    }
  }, WATCH_MS);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
