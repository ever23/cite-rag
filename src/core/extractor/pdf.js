import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

export const MIN_CHARS_PER_PDF_PAGE = 60;
export const OCR_PAGES_PER_BATCH = 5;

/**
 * Estima el conteo de páginas físicas desde la estructura binaria del PDF.
 * @param {Buffer} buffer
 * @returns {number}
 */
export function countPdfPages(buffer) {
  try {
    const str = buffer.toString('latin1');
    const matches = str.match(/\/Type\s*\/Page\b(?!s)/g);
    return matches && matches.length > 0 ? matches.length : 1;
  } catch {
    return 1;
  }
}

/**
 * Parsea el texto devuelto por el LLM delimitado por "=== PÁGINA X ===".
 * @param {string} rawText
 * @param {number} defaultStart
 * @param {number} defaultEnd
 * @returns {Array<{ num: number, text: string }>}
 */
export function parseBatchIntoPages(rawText, defaultStart, defaultEnd) {
  const pages = [];
  if (!rawText || typeof rawText !== 'string') return pages;

  const regex = /===\s*P[ÁA]GINA\s+(\d+)\s*===/gi;
  const matches = Array.from(rawText.matchAll(regex));

  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const pageNum = parseInt(matches[i][1], 10);
      const contentStart = matches[i].index + matches[i][0].length;
      const contentEnd = (i + 1 < matches.length) ? matches[i + 1].index : rawText.length;
      const pageContent = rawText.slice(contentStart, contentEnd).trim();

      if (!Number.isNaN(pageNum) && pageContent && !pageContent.includes('[Página sin texto normativo]')) {
        pages.push({ num: pageNum, text: pageContent });
      }
    }
  } else {
    // Si el LLM devolvió el texto sin el marcador para un lote de 1 página
    const trimmed = rawText.trim();
    if (trimmed && !trimmed.includes('[Página sin texto normativo]')) {
      pages.push({ num: defaultStart, text: trimmed });
    }
  }

  return pages;
}

/**
 * Busca si existe un archivo de caché OCR externo preexistente (ej. de Notas).
 * @param {string} filePath
 * @param {string} fileName
 * @param {string} [category]
 * @returns {Array<{ num: number, text: string }>|null}
 */
export function findExternalOcrJson(filePath, fileName, category = 'general') {
  const dir = path.dirname(filePath);
  const possiblePaths = [
    path.join(dir, 'ocr', category.toLowerCase(), `${fileName}.ocr.json`),
    path.join(dir, 'ocr', `${fileName}.ocr.json`),
    path.join(dir, `${fileName}.ocr.json`),
    path.join(dir, 'index', 'ocr', category.toLowerCase(), `${fileName}.ocr.json`),
    path.join(path.dirname(dir), 'index', 'ocr', category.toLowerCase(), `${fileName}.ocr.json`)
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (Array.isArray(data.pages) && data.pages.length > 0) {
          return data.pages.map(pg => ({ num: Number(pg.num), text: pg.text || '' }));
        }
      } catch { /* continuar */ }
    }
  }
  return null;
}

/**
 * Extrae texto de un archivo PDF, activando el subsistema OCR si el PDF es escaneado.
 *
 * @param {string} filePath
 * @param {Object} [options]
 * @param {Object} [options.storage] - Instancia de SqliteStorage
 * @param {string} [options.documentId] - ID del documento
 * @param {string} [options.fileName] - Nombre del archivo
 * @param {string} [options.category] - Categoría
 * @param {Function|Object} [options.llm] - Adaptador LLM para OCR
 * @returns {Promise<Array<{ num: number, text: string }>>}
 */
export async function extractPdf(filePath, options = {}) {
  const buffer = await fs.promises.readFile(filePath);
  const physicalPagesCount = countPdfPages(buffer);
  const fileName = options.fileName || path.basename(filePath);
  const category = options.category || 'general';
  const documentId = options.documentId || `${category}:${fileName}`.toLowerCase();
  const storage = options.storage || null;
  const llm = options.llm || null;

  // 1. Extraer texto estático con pdf-parse
  let nativePages = [];
  const pdfLib = require('pdf-parse');

  if (pdfLib?.PDFParse && typeof pdfLib.PDFParse === 'function') {
    const parser = new pdfLib.PDFParse({ data: new Uint8Array(buffer) });
    try {
      const res = await parser.getText();
      if (Array.isArray(res?.pages) && res.pages.length > 0) {
        nativePages = res.pages.map(p => ({ num: p.num, text: p.text || '' }));
      } else {
        const rawText = typeof res === 'string' ? res : (res?.text || '');
        const pageSplits = rawText.split('\f').filter(t => t.trim().length > 0);
        nativePages = pageSplits.length > 1
          ? pageSplits.map((text, idx) => ({ num: idx + 1, text: text.trim() }))
          : [{ num: 1, text: rawText }];
      }
    } finally {
      try { await parser.destroy?.(); } catch { /* ignore */ }
    }
  } else {
    const parseFn = typeof pdfLib === 'function' ? pdfLib : (pdfLib?.default || pdfLib);
    if (typeof parseFn === 'function') {
      const data = await parseFn(buffer);
      const rawText = data?.text || '';
      const pageSplits = rawText.split('\f');
      nativePages = pageSplits.length > 1
        ? pageSplits.map((text, idx) => ({ num: idx + 1, text: text.trim() })).filter(p => p.text.length > 0)
        : [{ num: 1, text: rawText.trim() }];
    }
  }

  // 2. Evaluar si es un PDF escaneado (densidad de caracteres < MIN_CHARS_PER_PDF_PAGE)
  const totalChars = nativePages.reduce((acc, p) => acc + (p.text || '').trim().length, 0);
  const effectiveTotalPages = Math.max(physicalPagesCount, nativePages.length, 1);
  const avgCharsPerPage = totalChars / effectiveTotalPages;
  const isScanned = totalChars === 0 || avgCharsPerPage < MIN_CHARS_PER_PDF_PAGE;

  if (!isScanned) {
    return nativePages;
  }

  // 3. SUBSISTEMA DE OCR:
  // Paso A: Verificar si ya existe en la tabla ocr_cache de SQLite
  if (storage) {
    const cachedOcr = storage.getOcrPages(documentId);
    if (cachedOcr.length >= effectiveTotalPages) {
      return cachedOcr;
    }
  }

  // Paso B: Verificar si existe una caché externa .ocr.json (ej. de Notas)
  const externalPages = findExternalOcrJson(filePath, fileName, category);
  if (externalPages && externalPages.length > 0) {
    if (storage) {
      storage.saveOcrBatch(documentId, fileName, externalPages);
    }
    return externalPages;
  }

  // Paso C: Si no hay LLM configurado, retornar lo que haya nativo con advertencia
  if (!llm) {
    console.warn(`[cite-rag] ⚠️ El archivo '${fileName}' es un PDF escaneado (${totalChars} caracteres en ${effectiveTotalPages} págs). Se requiere adaptador LLM o archivo .ocr.json para transcribirlo.`);
    return nativePages.filter(p => p.text.trim().length > 0);
  }

  // Paso D: Procesar por lotes de 5 páginas con la función LLM del usuario
  console.log(`[cite-rag] 📄 Iniciando OCR asistido por LLM para '${fileName}' (${effectiveTotalPages} páginas)...`);
  const finalOcrPagesMap = new Map();

  // Si ya había páginas previas en SQLite, cargarlas para reanudar
  if (storage) {
    for (const p of storage.getOcrPages(documentId)) {
      finalOcrPagesMap.set(p.num, p.text);
    }
  }

  for (let startPage = 1; startPage <= effectiveTotalPages; startPage += OCR_PAGES_PER_BATCH) {
    const endPage = Math.min(effectiveTotalPages, startPage + OCR_PAGES_PER_BATCH - 1);

    // Si todas las páginas de este lote ya están en caché, saltarlo
    let allPresent = true;
    for (let p = startPage; p <= endPage; p++) {
      if (!finalOcrPagesMap.has(p)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) continue;

    const prompt = `Actúa como un digitalizador documental de alta precisión para este archivo escaneado.
Procesa EXCLUSIVAMENTE desde la PÁGINA ${startPage} hasta la PÁGINA ${endPage} (inclusive) del documento PDF adjunto.

Reglas obligatorias:
1. Ignora cualquier página anterior a la ${startPage} o posterior a la ${endPage}.
2. Antes del contenido de cada página, coloca obligatoriamente el marcador exacto:
=== PÁGINA X ===
(donde X es el número de página física del PDF, desde ${startPage} hasta ${endPage}).
3. Digitaliza con fidelidad el contenido de todos los Títulos, Capítulos, Secciones, Artículos, tablas y parágrafos presentes en cada página.
4. Si una página dentro del rango está completamente en blanco o solo tiene un sello ilegible, escribe === PÁGINA X === seguido de "[Página sin texto normativo]".

Comienza inmediatamente con === PÁGINA ${startPage} ===:`;

    try {
      let rawText = '';
      if (typeof llm === 'function') {
        rawText = await llm(prompt, {
          type: 'ocr',
          fileName,
          fileBuffer: buffer,
          mimeType: 'application/pdf',
          rangeStart: startPage,
          rangeEnd: endPage
        });
      } else if (typeof llm?.ocr === 'function') {
        rawText = await llm.ocr(prompt, {
          fileName,
          fileBuffer: buffer,
          mimeType: 'application/pdf',
          rangeStart: startPage,
          rangeEnd: endPage
        });
      }

      const parsedPages = parseBatchIntoPages(rawText, startPage, endPage);

      for (const pg of parsedPages) {
        finalOcrPagesMap.set(pg.num, pg.text);
      }

      // Guardar incrementalmente en SQLite tras cada lote
      if (storage && parsedPages.length > 0) {
        storage.saveOcrBatch(documentId, fileName, parsedPages);
      }
    } catch (err) {
      console.warn(`[cite-rag] ⚠️ Error en lote OCR págs ${startPage}-${endPage} de '${fileName}': ${err.message}`);
      break;
    }
  }

  const result = Array.from(finalOcrPagesMap.entries())
    .map(([num, text]) => ({ num, text }))
    .sort((a, b) => a.num - b.num);

  return result.length > 0 ? result : nativePages;
}
