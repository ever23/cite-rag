import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { CREATE_TABLES_SQL } from './schema.js';

export class SqliteStorage {
  /**
   * @param {string} dbPath - Ruta al archivo SQLite o ':memory:'
   */
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  init() {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(CREATE_TABLES_SQL);
  }

  /**
   * Guarda o actualiza un documento y todos sus chunks en una sola transacción.
   * @param {Object} docData
   * @param {string} docData.id
   * @param {string} docData.filePath
   * @param {string} docData.fileName
   * @param {string} [docData.category]
   * @param {string} docData.hash
   * @param {Array<Object>} docData.chunks
   */
  saveDocument({ id, filePath, fileName, category = 'general', hash, chunks = [] }) {
    this.db.exec('BEGIN TRANSACTION;');
    try {
      // Eliminar versión previa si existe
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);

      // Insertar documento
      this.db.prepare(`
        INSERT INTO documents (id, file_path, file_name, category, hash, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, filePath, fileName, category, hash, Date.now());

      // Insertar chunks (los triggers actualizarán chunks_fts automáticamente)
      const insertChunk = this.db.prepare(`
        INSERT INTO chunks (id, document_id, file_name, category, section, page, header, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const c of chunks) {
        insertChunk.run(
          c.id,
          id,
          fileName,
          c.category || category,
          c.section || null,
          Number(c.page || 1),
          c.header || null,
          c.text
        );
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Obtiene un documento por su ID.
   * @param {string} id
   * @returns {Object|null}
   */
  getDocument(id) {
    const doc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
    return doc || null;
  }

  /**
   * Obtiene un documento por su ruta de archivo.
   * @param {string} filePath
   * @returns {Object|null}
   */
  getDocumentByPath(filePath) {
    const doc = this.db.prepare('SELECT * FROM documents WHERE file_path = ?').get(filePath);
    return doc || null;
  }

  /**
   * Lista todos los documentos indexados.
   * @returns {Array<Object>}
   */
  listDocuments() {
    return this.db.prepare('SELECT * FROM documents ORDER BY file_name ASC').all();
  }

  /**
   * Obtiene todos los chunks hermanos de una sección para un documento.
   * @param {string} documentId
   * @param {string} section
   * @returns {Array<Object>}
   */
  getSectionSiblings(documentId, section) {
    return this.db.prepare(`
      SELECT * FROM chunks
      WHERE document_id = ? AND section = ?
      ORDER BY page ASC, id ASC
    `).all(documentId, section);
  }

  /**
   * Obtiene todos los chunks de un documento.
   * @param {string} documentId
   * @returns {Array<Object>}
   */
  getDocumentChunks(documentId) {
    return this.db.prepare(`
      SELECT * FROM chunks
      WHERE document_id = ?
      ORDER BY page ASC, id ASC
    `).all(documentId);
  }

  /**
   * Guarda un lote de páginas transcritas por OCR en la tabla ocr_cache.
   * @param {string} documentId
   * @param {string} fileName
   * @param {Array<{ num: number, text: string }>} pages
   */
  saveOcrBatch(documentId, fileName, pages = []) {
    if (!pages || pages.length === 0) return;
    this.db.exec('BEGIN TRANSACTION;');
    try {
      const insertOcr = this.db.prepare(`
        INSERT OR REPLACE INTO ocr_cache (document_id, file_name, page, text, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      const now = Date.now();
      for (const p of pages) {
        insertOcr.run(documentId, fileName, Number(p.num), p.text, now);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Obtiene todas las páginas transcritas por OCR para un documento.
   * @param {string} documentId
   * @returns {Array<{ num: number, text: string }>}
   */
  getOcrPages(documentId) {
    const rows = this.db.prepare(`
      SELECT page as num, text FROM ocr_cache
      WHERE document_id = ?
      ORDER BY page ASC
    `).all(documentId);
    return rows.map(r => ({ num: Number(r.num), text: r.text }));
  }

  /**
   * Limpia las páginas en caché de OCR para un documento.
   * @param {string} documentId
   */
  clearOcrPages(documentId) {
    this.db.prepare('DELETE FROM ocr_cache WHERE document_id = ?').run(documentId);
  }

  /**
   * Búsqueda léxica FTS5 con BM25.
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.k=16]
   * @param {string|string[]} [options.category]
   * @param {string} [options.fileName]
   * @returns {Array<Object>}
   */
  search(query, { k = 16, category = null, fileName = null } = {}) {
    if (!query || typeof query !== 'string' || !query.trim()) return [];

    const cleanTokens = query
      .replace(/[^\w\sáéíóúÁÉÍÓÚñÑ]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(t => t.length > 1);

    if (cleanTokens.length === 0) return [];

    const ftsQuery = cleanTokens.map(t => `"${t}"*`).join(' OR ');

    let sql = `
      SELECT c.*, -bm25(chunks_fts) as score
      FROM chunks_fts f
      JOIN chunks c ON c.rowid = f.rowid
      WHERE chunks_fts MATCH ?
    `;
    const params = [ftsQuery];

    if (category) {
      if (Array.isArray(category)) {
        const placeholders = category.map(() => '?').join(', ');
        sql += ` AND c.category IN (${placeholders})`;
        params.push(...category);
      } else {
        sql += ' AND c.category = ?';
        params.push(category);
      }
    }

    if (fileName) {
      sql += ' AND c.file_name = ?';
      params.push(fileName);
    }

    sql += ' ORDER BY score DESC LIMIT ?';
    params.push(k);

    return this.db.prepare(sql).all(...params);
  }

  /**
   * Elimina un documento y sus chunks en cascada.
   * @param {string} id
   */
  deleteDocument(id) {
    this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    this.clearOcrPages(id);
  }

  close() {
    this.db.close();
  }
}
