import path from 'path';
import { extractDocx } from './docx.js';
import { extractPdf } from './pdf.js';
import { extractText } from './text.js';

export const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.md', '.txt']);

/**
 * Router unificado de extracción de documentos por extensión.
 * @param {string} filePath
 * @returns {Promise<Array<{ num: number, text: string }>>}
 */
export async function extractDocument(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf':
      return await extractPdf(filePath);
    case '.docx':
      return await extractDocx(filePath);
    case '.md':
    case '.txt':
      return await extractText(filePath);
    default:
      throw new Error(`Extensión no soportada: '${ext}'. Extensiones válidas: ${Array.from(SUPPORTED_EXTENSIONS).join(', ')}`);
  }
}
