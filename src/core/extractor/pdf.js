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
 * Generates the OCR prompt in English for token efficiency, with an anti-recitation variant.
 * @param {number} rangeStart
 * @param {number} rangeEnd
 * @param {boolean} [avoidRecitation=false]
 * @returns {string}
 */
export function buildOcrPrompt(rangeStart, rangeEnd, avoidRecitation = false) {
  if (avoidRecitation) {
    return `Act as an academic document analyst.
Extract and structure the normative and educational content from PAGE ${rangeStart} to PAGE ${rangeEnd} (inclusive) of the attached document into clean Markdown.

Formatting instructions:
1. Ignore any pages outside the range ${rangeStart} to ${rangeEnd}.
2. Begin each page with this exact marker:
=== PÁGINA X ===
(where X is the physical document page number, from ${rangeStart} to ${rangeEnd}).
3. Structure the document using standard Markdown headings: # for major titles/chapters, ## for sections, ### for articles or subsections.
4. Format any tables using standard Markdown pipes (| Col 1 | Col 2 |) and lists with standard bullets (- or 1.).
5. Retain original wording, codes, numerical data, and legal text in their original language.
6. If a page within range is completely blank or contains only unreadable stamps, write === PÁGINA X === followed by "[Página sin texto normativo]".

Begin with === PÁGINA ${rangeStart} ===:`;
  }

  return `Act as an academic document structure analyzer.
Process EXCLUSIVELY from PAGE ${rangeStart} to PAGE ${rangeEnd} (inclusive) of the attached document.

Rules:
1. Ignore any pages outside the range ${rangeStart} to ${rangeEnd}.
2. Precede each page with this exact delimiter:
=== PÁGINA X ===
(where X is the physical document page number, from ${rangeStart} to ${rangeEnd}).
3. Format output in clean Markdown: use # for main titles/chapters, ## for sections/divisions, and ### for articles or subsections.
4. Format tables using standard Markdown pipes (| Header 1 | Header 2 |) and lists with standard bullets (- or 1.).
5. Preserve exact wording, codes, numbers, and paragraphs in the original language.
6. If a page has no readable normative text or only unreadable stamps, write === PÁGINA X === followed by "[Página sin texto normativo]".

Begin immediately with === PÁGINA ${rangeStart} ===:`;
}

/**
 * Parsea el texto devuelto por el LLM delimitado por "=== PÁGINA X ===".
 * @param {string} rawText
 * @param {number} defaultStart
 * @param {number} defaultEnd
 * @param {Object} [options]
 * @param {boolean} [options.includeEmpty=false] - Si es true, incluye páginas marcadas sin texto normativo con text: ''
 * @returns {Array<{ num: number, text: string }>}
 */
export function parseBatchIntoPages(rawText, defaultStart, defaultEnd, { includeEmpty = false } = {}) {
  const pages = [];
  if (!rawText || typeof rawText !== 'string') return pages;

  const regex = /===\s*P[ÁA]GINA\s+(\d+)\s*===/gi;
  const matches = Array.from(rawText.matchAll(regex));

  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const pageNum = parseInt(matches[i][1], 10);
      const contentStart = matches[i].index + matches[i][0].length;
      const contentEnd = (i + 1 < matches.length) ? matches[i + 1].index : rawText.length;
      const rawContent = rawText.slice(contentStart, contentEnd).trim();
      const isBlank = !rawContent || rawContent.includes('[Página sin texto normativo]');

      if (!Number.isNaN(pageNum)) {
        if (!isBlank) {
          pages.push({ num: pageNum, text: rawContent });
        } else if (includeEmpty) {
          pages.push({ num: pageNum, text: '' });
        }
      }
    }
  } else {
    // Si el LLM devolvió el texto sin el marcador para un lote de 1 página
    const trimmed = rawText.trim();
    const isBlank = !trimmed || trimmed.includes('[Página sin texto normativo]');
    if (!isBlank) {
      pages.push({ num: defaultStart, text: trimmed });
    } else if (includeEmpty) {
      pages.push({ num: defaultStart, text: '' });
    }
  }

  return pages;
}

/**
 * Extrae texto de un archivo PDF, activando el subsistema OCR si el PDF es escaneado.
 * Todo el almacenamiento, verificación de integridad y reanudación incremental se maneja en SQLite3.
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
  // Polyfill de DOMMatrix para entornos headless / Node.js / Termux donde no existe canvas nativo
  if (typeof globalThis.DOMMatrix === 'undefined') {
    globalThis.DOMMatrix = class DOMMatrix {
      constructor() {
        this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      }
      translate() { return this; }
      scale() { return this; }
      rotate() { return this; }
      multiply() { return this; }
      preMultiplySelf() { return this; }
      invertSelf() { return this; }
    };
  }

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

  // 3. SUBSISTEMA DE OCR (100% SQLite3):
  const finalOcrPagesMap = new Map();

  // Paso A: Cargar todas las páginas ya registradas en la base de datos SQLite
  if (storage) {
    const cachedRows = storage.getOcrPages(documentId);
    for (const p of cachedRows) {
      if (p && typeof p.num === 'number') {
        finalOcrPagesMap.set(p.num, p.text || '');
      }
    }
  }

  // Paso B: Verificar si el documento ya está completamente transcrito en SQLite
  let isComplete = effectiveTotalPages > 0 && finalOcrPagesMap.size >= effectiveTotalPages;
  if (!isComplete && finalOcrPagesMap.size > 0) {
    // Si tiene al menos todas las páginas desde 1 hasta effectiveTotalPages
    isComplete = true;
    for (let p = 1; p <= effectiveTotalPages; p++) {
      if (!finalOcrPagesMap.has(p)) {
        isComplete = false;
        break;
      }
    }
  }

  if (isComplete) {
    console.log(`[cite-rag] ⚡ OCR completo cargado desde SQLite para '${fileName}' (${finalOcrPagesMap.size}/${effectiveTotalPages} págs).`);
    return Array.from(finalOcrPagesMap.entries())
      .map(([num, text]) => ({ num, text }))
      .filter(p => p.text && p.text.trim().length > 0)
      .sort((a, b) => a.num - b.num);
  }

  // Paso C: Si no hay LLM configurado, retornar lo disponible en SQLite con advertencia
  if (!llm) {
    console.warn(`[cite-rag] ⚠️ El archivo '${fileName}' es un PDF escaneado (${totalChars} caracteres en ${effectiveTotalPages} págs). Se requiere adaptador LLM configurado para transcribirlo.`);
    if (finalOcrPagesMap.size > 0) {
      return Array.from(finalOcrPagesMap.entries())
        .map(([num, text]) => ({ num, text }))
        .filter(p => p.text && p.text.trim().length > 0)
        .sort((a, b) => a.num - b.num);
    }
    return nativePages.filter(p => p.text.trim().length > 0);
  }

  // Paso D: Procesar por lotes de 5 páginas reanudando exactamente donde quedó
  if (finalOcrPagesMap.size > 0) {
    console.log(`[cite-rag] 🔄 Retomando OCR incremental para '${fileName}' (${finalOcrPagesMap.size}/${effectiveTotalPages} págs ya en SQLite)...`);
  } else {
    console.log(`[cite-rag] 📄 Iniciando OCR asistido por LLM para '${fileName}' (${effectiveTotalPages} páginas)...`);
  }

  for (let startPage = 1; startPage <= effectiveTotalPages; startPage += OCR_PAGES_PER_BATCH) {
    const endPage = Math.min(effectiveTotalPages, startPage + OCR_PAGES_PER_BATCH - 1);

    // Si todas las páginas de este lote ya están en SQLite, saltarlo
    let allPresent = true;
    for (let p = startPage; p <= endPage; p++) {
      if (!finalOcrPagesMap.has(p)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) continue;

    const callOcr = async (start, end, avoidRecitation = false) => {
      const prompt = buildOcrPrompt(start, end, avoidRecitation);
      const opts = {
        type: 'ocr',
        fileName,
        fileBuffer: buffer,
        mimeType: 'application/pdf',
        rangeStart: start,
        rangeEnd: end,
        avoidRecitation,
        temperature: avoidRecitation ? 0.25 : 0.1
      };
      if (typeof llm === 'function') {
        return await llm(prompt, opts);
      } else if (typeof llm?.ocr === 'function') {
        return await llm.ocr(prompt, opts);
      }
      return '';
    };

    try {
      const rawText = await callOcr(startPage, endPage, false);
      const parsedPages = parseBatchIntoPages(rawText, startPage, endPage, { includeEmpty: true });

      for (const pg of parsedPages) {
        finalOcrPagesMap.set(pg.num, pg.text || '');
      }

      // Guardar incrementalmente en SQLite
      if (storage && parsedPages.length > 0) {
        storage.saveOcrBatch(documentId, fileName, parsedPages);
      }
    } catch (err) {
      console.warn(`[cite-rag] ⚠️ Lote OCR págs ${startPage}-${endPage} falló (${err.message}).`);

      // Si el lote de varias páginas falla (ej. RECITATION o corte), rescatar página por página
      if (endPage > startPage) {
        console.warn(`[cite-rag] 🔄 Reintentando páginas ${startPage}-${endPage} individualmente con modo estructurado anti-RECITATION...`);
        for (let singlePage = startPage; singlePage <= endPage; singlePage++) {
          if (finalOcrPagesMap.has(singlePage)) continue;
          try {
            const singleText = await callOcr(singlePage, singlePage, true);
            const singleParsed = parseBatchIntoPages(singleText, singlePage, singlePage, { includeEmpty: true });
            for (const pg of singleParsed) {
              finalOcrPagesMap.set(pg.num, pg.text || '');
            }
            if (storage && singleParsed.length > 0) {
              storage.saveOcrBatch(documentId, fileName, singleParsed);
            }
          } catch (singleErr) {
            console.warn(`[cite-rag] ⚠️ No se obtuvo transcripción para la página ${singlePage} de '${fileName}': ${singleErr.message}`);
          }
        }
      }
    }
  }

  if (storage && finalOcrPagesMap.size > 0) {
    console.log(`[cite-rag] 💾 Progreso OCR guardado en SQLite para '${fileName}': ${finalOcrPagesMap.size}/${effectiveTotalPages} páginas.`);
  }

  const result = Array.from(finalOcrPagesMap.entries())
    .map(([num, text]) => ({ num, text }))
    .filter(p => p.text && p.text.trim().length > 0)
    .sort((a, b) => a.num - b.num);

  return result.length > 0 ? result : nativePages;
}
