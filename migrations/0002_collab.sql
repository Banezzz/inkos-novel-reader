-- Collaboration + live writing status + cloud bookmarks (2026-11-10 fancy bookstore)

CREATE TABLE IF NOT EXISTS writing_status (
  book_id TEXT PRIMARY KEY,
  last_chapter INTEGER NOT NULL DEFAULT 0,
  writing_chapter INTEGER,
  stage TEXT NOT NULL DEFAULT 'idle',
  model TEXT NOT NULL DEFAULT '',
  reasoning TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'idle',
  detail TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback_notes (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'general',
  target_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_book ON feedback_notes(book_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_notes(status, created_at DESC);

CREATE TABLE IF NOT EXISTS assistant_threads (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  title TEXT NOT NULL DEFAULT '墨韵助手',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL DEFAULT 'default',
  book_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assistant_thread ON assistant_messages(thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS reader_bookmarks (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  chapter_num INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  percent REAL NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reader_bookmarks_book ON reader_bookmarks(book_id, created_at DESC);
