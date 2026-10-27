export const CREATE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  category TEXT DEFAULT 'general',
  hash TEXT NOT NULL,
  indexed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  category TEXT DEFAULT 'general',
  section TEXT,
  page INTEGER NOT NULL,
  header TEXT,
  text TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chunks_doc_section ON chunks(document_id, section);
CREATE INDEX IF NOT EXISTS idx_chunks_page ON chunks(page);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text,
  section,
  header,
  content='chunks',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text, section, header)
  VALUES (new.rowid, new.text, new.section, new.header);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, section, header)
  VALUES('delete', old.rowid, old.text, old.section, old.header);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, section, header)
  VALUES('delete', old.rowid, old.text, old.section, old.header);
  INSERT INTO chunks_fts(rowid, text, section, header)
  VALUES (new.rowid, new.text, new.section, new.header);
END;

CREATE TABLE IF NOT EXISTS ocr_cache (
  document_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  page INTEGER NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (document_id, page)
);

CREATE INDEX IF NOT EXISTS idx_ocr_doc ON ocr_cache(document_id);
`;
