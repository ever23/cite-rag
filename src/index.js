import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { SqliteStorage } from './core/storage/sqlite.js';
import { extractDocument, SUPPORTED_EXTENSIONS } from './core/extractor/index.js';
import { buildDocumentAST } from './core/ast/parser.js';
import { compileASTToChunks } from './core/ast/chunker.js';
import { applySectionSiblingCohesion } from './core/retriever/cohesion.js';
import { evaluateGate2Rerank } from './ai/gateEvaluator.js';
import { verificarGrounding } from './ai/grounding.js';

export const DEFAULT_ABSTENCION = 'No se encontró información suficiente en los documentos para responder a esta consulta con citas verificables.';

export const DEFAULT_GENERATOR_SYSTEM_PROMPT = `Eres un asistente de consulta documental con máxima fidelidad a las fuentes provistas.
Responde a la consulta del usuario ÚNICAMENTE basándote en los pasajes provistos.
Regla obligatoria: Debes extraer y reportar las citas textuales exactas que justifican tu respuesta.
Si los pasajes no contienen la respuesta a la consulta, declara "encontrado: false".

Responde en formato JSON estricto con la siguiente estructura:
{
  "encontrado": true | false,
  "respuesta": "Tu respuesta redactada basándote en los pasajes...",
  "citas": [
    { "chunk_id": "ID_DEL_CHUNK", "texto_literal": "Cita textual exacta extraída del pasaje" }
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
    const candidates = this.storage.search(query, { k, category, fileName });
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
    const catParam = categoria || carrera;
    const categoryFilter = catParam
      ? (Array.isArray(catParam) ? catParam : [catParam])
      : null;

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

    // GENERACIÓN CON CITAS (Si no hay LLM configurado, devuelve los fragmentos en texto)
    if (!this.llm) {
      return {
        estado: 'respondido',
        respuesta: finalChunks.map(c => c.text).join('\n\n---\n\n'),
        fuentes: finalChunks.map(c => ({
          documento: c.file_name,
          categoria: c.category,
          pagina: c.page
        })),
        citas: [],
        metricas
      };
    }

    metricas.llamadasLLM++;
    let generacion = null;

    try {
      if (typeof this.llm === 'function') {
        const contextBlock = finalChunks.map(c =>
          `=== CHUNK_ID: ${c.id} (Documento: ${c.file_name}, Página: ${c.page}) ===\n${c.text}`
        ).join('\n\n');

        const prompt = `CONSULTA DEL USUARIO:\n"${pregunta}"\n\nPASAJES OFICIALES:\n${contextBlock}\n\nResponde en el formato JSON indicado:`;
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

  close() {
    this.storage.close();
  }
}

export default CiteRag;
