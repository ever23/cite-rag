import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { SqliteStorage, normalizeCategoryFilter } from './core/storage/sqlite.js';
import { extractDocument, SUPPORTED_EXTENSIONS } from './core/extractor/index.js';
import { buildDocumentAST } from './core/ast/parser.js';
import { compileASTToChunks } from './core/ast/chunker.js';
import { applySectionSiblingCohesion } from './core/retriever/cohesion.js';
import { evaluateGate2Rerank } from './ai/gateEvaluator.js';
import { verificarGrounding } from './ai/grounding.js';

export const DEFAULT_ABSTENCION = 'No se encontró información suficiente en los documentos para responder a esta consulta con citas verificables.';

export const DEFAULT_GENERATOR_SYSTEM_PROMPT = `You are a faithful document QA assistant.
Answer the user query SOLELY based on the provided passages.
Mandatory rule: You must extract and report exact literal citations supporting your answer.
If the passages do not contain enough evidence to answer, set "encontrado": false.
Reply in the same language as the user query.

Output ONLY valid JSON matching this schema:
{
  "encontrado": true | false,
  "respuesta": "Your answer text based on the passages...",
  "citas": [
    { "chunk_id": "CHUNK_ID", "texto_literal": "Exact literal quote extracted from the passage" }
  ]
}`;

export class CiteRag {
  /**
   * @param {Object} [options]
   * @param {string} [options.storage] - Ruta a la base de datos SQLite (.cite-rag/index.db)
   * @param {string} [options.docsDir] - Directorio base de documentos (para ubicar la BD allí por defecto)
   * @param {Function|Object} [options.llm] - Adaptador opcional para Modo con IA
   * @param {number} [options.topK=16]
   * @param {number} [options.minBm25=0.5]
   * @param {number} [options.minRerank=6]
   * @param {number} [options.maxFinalChunks=5]
   * @param {string} [options.mensajeAbstencion]
   */
  constructor(options = {}) {
    this.options = options;
    this.llm = options.llm || null;
    this.topK = Number(options.topK || 16);
    this.minBm25 = Number(options.minBm25 ?? 0.000001);
    this.minRerank = Number(options.minRerank || 6);
    this.maxFinalChunks = Number(options.maxFinalChunks || 5);
    this.mensajeAbstencion = options.mensajeAbstencion || DEFAULT_ABSTENCION;

    // Determinar la ubicación de la base de datos SQLite
    let dbPath = options.storage;
    if (!dbPath) {
      if (options.docsDir) {
        dbPath = path.join(path.resolve(options.docsDir), '.cite-rag', 'index.db');
      } else {
        dbPath = path.join(process.cwd(), '.cite-rag', 'index.db');
      }
    }

    this.storage = new SqliteStorage(dbPath);
  }

  /**
   * Calcula un hash rápido para detectar si un archivo cambió.
   * @private
   */
  _computeFileHash(filePath) {
    const stat = fs.statSync(filePath);
    return `${stat.size}-${stat.mtimeMs}`;
  }

  /**
   * Escanea recursivamente un directorio en busca de archivos soportados.
   * Ignora carpetas ocultas (como .git o .cite-rag) y node_modules.
   * @private
   */
  _scanDir(dirPath) {
    const files = [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        files.push(...this._scanDir(fullPath));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_EXTENSIONS.has(ext)) {
          files.push(fullPath);
        }
      }
    }
    return files;
  }

  /**
   * Indexa un archivo individual o un directorio completo en la base de datos SQLite FTS5.
   * @param {string} targetPath - Ruta del archivo o carpeta a indexar
   * @param {Object} [options]
   * @param {string} [options.category] - Categoría opcional
   * @param {boolean} [options.force=false] - Forzar reindexación aunque no haya cambiado el archivo
   * @returns {Promise<{ totalDocumentos: number, totalChunks: number, archivos: Array<Object> }>}
   */
  async index(targetPath, { category = 'general', force = false } = {}) {
    const resolvedPath = path.resolve(targetPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Ruta no encontrada para indexar: '${resolvedPath}'`);
    }

    const stat = fs.statSync(resolvedPath);
    const filePaths = stat.isDirectory() ? this._scanDir(resolvedPath) : [resolvedPath];
    const archivos = [];
    let totalChunks = 0;

    for (const filePath of filePaths) {
      const fileName = path.basename(filePath);
      const fileCategory = category;
      const docId = `${fileCategory}:${fileName}`.toLowerCase();
      const currentHash = this._computeFileHash(filePath);

      const existingDoc = this.storage.getDocument(docId);
      if (!force && existingDoc && existingDoc.hash === currentHash) {
        const existingChunks = this.storage.getDocumentChunks(docId);
        archivos.push({
          fileName,
          category: fileCategory,
          chunksCount: existingChunks.length,
          cached: true
        });
        totalChunks += existingChunks.length;
        continue;
      }

      // Extraer páginas de texto (con soporte OCR en SQLite y fallback LLM)
      const pages = await extractDocument(filePath, {
        storage: this.storage,
        documentId: docId,
        fileName,
        category: fileCategory,
        llm: this.llm
      });

      // Construir AST continuo
      const ast = buildDocumentAST(pages, { fileName, category: fileCategory });

      // Compilar a fragmentos estructurados con herencia de contexto y tablas
      const chunks = compileASTToChunks(ast, {
        fileName,
        category: fileCategory
      });

      // Persistir en SQLite FTS5
      this.storage.saveDocument({
        id: docId,
        filePath,
        fileName,
        category: fileCategory,
        hash: currentHash,
        chunks
      });

      archivos.push({
        fileName,
        category: fileCategory,
        chunksCount: chunks.length,
        cached: false
      });
      totalChunks += chunks.length;
    }

    return {
      totalDocumentos: archivos.length,
      totalChunks,
      archivos
    };
  }

  /**
   * Modo Puro: Búsqueda léxica ultrarrápida con Section Sibling Cohesion (0 tokens de IA).
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.k]
   * @param {string|string[]} [options.category]
   * @param {string} [options.fileName]
   * @returns {Promise<{ chunks: Array<Object>, totalMatches: number, query: string }>}
   */
  async search(query, { k = this.topK, category = null, fileName = null } = {}) {
    const categoryFilter = normalizeCategoryFilter(category);
    const candidates = this.storage.search(query, { k, category: categoryFilter, fileName });
    if (candidates.length === 0) {
      return { chunks: [], totalMatches: 0, query };
    }

    const primaryWinner = candidates[0];
    const finalChunks = applySectionSiblingCohesion({
      primaryWinner,
      topApproved: candidates,
      storage: this.storage,
      maxFinalChunks: k
    });

    return {
      chunks: finalChunks,
      totalMatches: finalChunks.length,
      query
    };
  }

  /**
   * Modo Aumentado: Pipeline completo con 3 compuertas (Gate 1 -> Gate 2 -> Gate 3).
   * @param {Object} params
   * @param {string} params.pregunta
   * @param {string|string[]} [params.carrera] - Alias de categoría
   * @param {string|string[]} [params.categoria]
   * @param {string} [params.nombre_documento]
   * @returns {Promise<Object>}
   */
  async consultar({ pregunta, carrera = null, categoria = null, nombre_documento = null }) {
    const metricas = {
      candidatosCount: 0,
      maxBm25: 0,
      maxRerank: 0,
      llamadasLLM: 0
    };

    if (!pregunta || typeof pregunta !== 'string' || !pregunta.trim()) {
      return {
        estado: 'abstencion',
        motivo: 'Pregunta vacía',
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    // Resolver categorías
    const categoryFilter = normalizeCategoryFilter(categoria || carrera);

    // 1. Búsqueda Léxica SQLite FTS5 (BM25)
    const candidates = this.storage.search(pregunta, {
      k: this.topK,
      category: categoryFilter,
      fileName: nombre_documento
    });

    metricas.candidatosCount = candidates.length;
    if (candidates.length > 0) {
      metricas.maxBm25 = Number(candidates[0].score.toFixed(3));
    }

    // GATE 1: Umbral léxico mínimo
    if (candidates.length === 0 || candidates[0].score < this.minBm25) {
      return {
        estado: 'abstencion',
        motivo: 'gate_bm25_insuficiente',
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    // GATE 2: Rerank semántico (con fallback determinista según Regla 3)
    metricas.llamadasLLM++;
    const { approved, evaluations } = await evaluateGate2Rerank({
      query: pregunta,
      candidatos: candidates,
      llm: this.llm,
      minRerank: this.minRerank
    });

    if (approved.length > 0) {
      metricas.maxRerank = approved[0].relevancia;
    }

    if (approved.length === 0) {
      return {
        estado: 'abstencion',
        motivo: 'gate_rerank_sin_respuesta_directa',
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    // COHESIÓN DE SECCIÓN UNIVERSAL (Regla 1)
    const primaryWinner = approved[0];
    const finalChunks = applySectionSiblingCohesion({
      primaryWinner,
      topApproved: approved,
      storage: this.storage,
      maxFinalChunks: this.maxFinalChunks
    });

    // GENERACIÓN CON CITAS (Si no hay LLM configurado, devuelve los fragmentos en texto y citas hidratadas)
    if (!this.llm) {
      return {
        estado: 'respondido',
        respuesta: finalChunks.map(c => c.text).join('\n\n---\n\n'),
        fuentes: finalChunks.map(c => ({
          documento: c.file_name,
          categoria: c.category,
          pagina: c.page
        })),
        citas: finalChunks.map(c => ({
          chunk_id: c.id,
          texto_literal: c.text,
          fileName: c.file_name,
          documento: c.file_name,
          categoria: c.category,
          pagina: c.page,
          seccion: c.section || null
        })),
        metricas
      };
    }

    metricas.llamadasLLM++;
    let generacion = null;

    try {
      if (typeof this.llm === 'function') {
        const contextBlock = finalChunks.map(c =>
          `=== CHUNK_ID: ${c.id} (Doc: ${c.file_name}, Page: ${c.page}) ===\n${c.text}`
        ).join('\n\n');

        const prompt = `USER QUERY:\n"${pregunta}"\n\nOFFICIAL PASSAGES:\n${contextBlock}\n\nRespond with the required JSON structure:`;
        const rawGen = await this.llm(prompt, {
          type: 'generate',
          systemPrompt: DEFAULT_GENERATOR_SYSTEM_PROMPT
        });

        const jsonStr = typeof rawGen === 'string'
          ? rawGen.replace(/```(?:json)?/gi, '').trim()
          : JSON.stringify(rawGen);
        generacion = JSON.parse(jsonStr);
      } else if (typeof this.llm?.generarRespuesta === 'function') {
        generacion = await this.llm.generarRespuesta({
          pregunta,
          topChunks: finalChunks
        });
      }
    } catch (err) {
      return {
        estado: 'abstencion',
        motivo: `error_api_generador: ${err.message}`,
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    if (!generacion?.encontrado) {
      return {
        estado: 'abstencion',
        motivo: 'generador_no_encontrado',
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    // GATE 3: Verificación determinista de citas literales (Grounding)
    const { valido, citasValidadas } = verificarGrounding(generacion.citas, finalChunks);

    if (!valido && finalChunks.length > 0) {
      return {
        estado: 'abstencion',
        motivo: 'gate_grounding_citas_no_verificadas',
        respuesta: this.mensajeAbstencion,
        fuentes: [],
        citas: [],
        metricas
      };
    }

    const fuentesMap = new Map();
    for (const c of finalChunks) {
      const key = `${c.file_name}#p${c.page}`;
      if (!fuentesMap.has(key)) {
        fuentesMap.set(key, {
          documento: c.file_name,
          categoria: c.category,
          pagina: c.page
        });
      }
    }

    return {
      estado: 'respondido',
      respuesta: generacion.respuesta,
      fuentes: Array.from(fuentesMap.values()),
      citas: citasValidadas,
      metricas
    };
  }

  /**
   * Elimina un documento del índice por nombre de archivo (y opcionalmente por categoría).
   * @param {string} fileName
   * @param {Object} [options]
   * @param {string} [options.category]
   * @returns {{ documentsDeleted: number, chunksDeleted: number }}
   */
  deleteDocument(fileName, options = {}) {
    return this.storage.deleteDocumentByName(fileName, options);
  }

  /**
   * Lista los documentos indexados (opcionalmente filtrados por categoría).
   * @param {Object} [options]
   * @param {string|string[]} [options.category]
   * @returns {Array<Object>}
   */
  listDocuments(options = {}) {
    return this.storage.listDocuments(options);
  }

  /**
   * Retorna estadísticas agregadas de documentos y chunks indexados.
   * @param {Object} [options]
   * @param {string|string[]} [options.category]
   * @returns {{ totalDocumentos: number, totalChunks: number, archivos: Array<{ file_name: string, category: string, chunks: number }> }}
   */
  getStats(options = {}) {
    return this.storage.getStats(options);
  }

  /**
   * Ejecuta una función con una instancia de CiteRag y garantiza el cierre de SQLite en finally.
   * @template T
   * @param {Object} options
   * @param {(engine: CiteRag) => Promise<T>|T} fn
   * @returns {Promise<T>}
   */
  static async withEngine(options, fn) {
    const engine = new CiteRag(options);
    try {
      return await fn(engine);
    } finally {
      engine.close();
    }
  }

  close() {
    this.storage.close();
  }
}

export default CiteRag;
