import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

function countPdfPagesFallback(buffer) {
  try {
    const str = buffer.toString('latin1');
    const matches = str.match(/\/Type\s*\/Page\b(?!s)/g);
    return matches && matches.length > 0 ? matches.length : 1;
  } catch {
    return 1;
  }
}

/**
 * Extrae páginas con texto desde un archivo PDF.
 * @param {string} filePath
 * @returns {Promise<Array<{ num: number, text: string }>>}
 */
export async function extractPdf(filePath) {
  const buffer = await fs.promises.readFile(filePath);
  const fallbackPageCount = countPdfPagesFallback(buffer);
  const pdfLib = require('pdf-parse');

  // Soporte para pdf-parse v2 (class-based)
  if (pdfLib?.PDFParse && typeof pdfLib.PDFParse === 'function') {
    const parser = new pdfLib.PDFParse({ data: new Uint8Array(buffer) });
    try {
      const res = await parser.getText();
      if (Array.isArray(res?.pages) && res.pages.length > 0) {
        return res.pages.map(p => ({ num: p.num, text: p.text || '' }));
      }
      const rawText = typeof res === 'string' ? res : (res?.text || '');
      const pageSplits = rawText.split('\f').filter(t => t.trim().length > 0);
      return pageSplits.length > 1
        ? pageSplits.map((text, idx) => ({ num: idx + 1, text: text.trim() }))
        : [{ num: 1, text: rawText }];
    } finally {
      try { await parser.destroy?.(); } catch { /* ignore */ }
    }
  }

  // Soporte para pdf-parse v1 (function-based)
  const parseFn = typeof pdfLib === 'function' ? pdfLib : (pdfLib?.default || pdfLib);
  if (typeof parseFn === 'function') {
    const data = await parseFn(buffer);
    const rawText = data?.text || '';
    const pageSplits = rawText.split('\f');
    const pages = pageSplits.length > 1
      ? pageSplits.map((text, idx) => ({ num: idx + 1, text: text.trim() })).filter(p => p.text.length > 0)
      : [{ num: 1, text: rawText.trim() }];
    return pages.length > 0 ? pages : [{ num: 1, text: rawText }];
  }

  throw new Error('No se pudo inicializar pdf-parse para procesar el documento PDF.');
}
