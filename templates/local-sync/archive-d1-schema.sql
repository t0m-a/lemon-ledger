-- Lemon Ledger v0.4 — Tier-2 Archive Federation D1 Schema
-- Apply with:
--   npx wrangler d1 execute lemon-ledger-archive --remote --file=templates/local-sync/archive-d1-schema.sql

CREATE TABLE IF NOT EXISTS archive_docs (
  doc_id TEXT PRIMARY KEY,
  rel_path TEXT UNIQUE NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'global',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  summary TEXT,
  source_uri TEXT,
  source_type TEXT NOT NULL DEFAULT 'markdown',
  content_hash TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_archive_docs_namespace_updated
  ON archive_docs (namespace, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_archive_docs_rel_path
  ON archive_docs (rel_path);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  title,
  summary,
  content,
  rel_path,
  source_type,
  content='archive_docs',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS archive_docs_ai AFTER INSERT ON archive_docs BEGIN
  INSERT INTO archive_fts(rowid, title, summary, content, rel_path, source_type)
  VALUES (new.rowid, new.title, COALESCE(new.summary, ''), new.content, new.rel_path, new.source_type);
END;

CREATE TRIGGER IF NOT EXISTS archive_docs_ad AFTER DELETE ON archive_docs BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, title, summary, content, rel_path, source_type)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.summary, ''), old.content, old.rel_path, old.source_type);
END;

CREATE TRIGGER IF NOT EXISTS archive_docs_au AFTER UPDATE ON archive_docs BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, title, summary, content, rel_path, source_type)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.summary, ''), old.content, old.rel_path, old.source_type);
  INSERT INTO archive_fts(rowid, title, summary, content, rel_path, source_type)
  VALUES (new.rowid, new.title, COALESCE(new.summary, ''), new.content, new.rel_path, new.source_type);
END;
