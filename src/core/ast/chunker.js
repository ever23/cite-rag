import { tokenize } from '../tokenizer/spanish.js';
import { DEFAULT_TARGET_CHUNK_SIZE, DEFAULT_CHUNK_OVERLAP } from './parser.js';

/**
 * Compila el Árbol AST en fragmentos (chunks) cohesivos listos para el índice SQLite FTS5 y Rerank.
 *
 * Garantías:
 *  - Fusión inter-página: Si una sección o lista cruza de página, conserva el encabezado.
 *  - Preservación de Tablas: Repite la cabecera (`header`) y el `leadIn` en fragmentos de continuación.
 *  - Herencia de contexto: Prefija `[Contexto: ...]` y `[Encabezado: ...]` cuando no estén en el texto.
 *  - Enriquecimiento Padre -> Hijos: Añade un índice estructural compacto de subsecciones hijas.
 *
 * @param {{ sections: Array<Object> }} ast
 * @param {Object} options
 * @param {string} options.fileName
 * @param {string} [options.category]
 * @param {number} [options.targetChunkSize=1250]
 * @param {number} [options.chunkOverlap=220]
 * @returns {Array<{ id: string, fileName: string, category: string, section: string|null, page: number, text: string, tokens: string[] }>}
 */
export function compileASTToChunks(ast, {
  fileName,
  category = 'general',
  targetChunkSize = DEFAULT_TARGET_CHUNK_SIZE,
  chunkOverlap = DEFAULT_CHUNK_OVERLAP
}) {
  const chunks = [];
  let chunkIndex = 0;

  const emitChunk = (rawText, pageNum, breadcrumb, headerInfo = null) => {
    const trimmed = (rawText || '').trim();
    if (!trimmed) return;

    let finalText = trimmed;
    if (breadcrumb) {
      const normCrumb = breadcrumb.toLowerCase().trim();
      const hasBreadcrumb = finalText.toLowerCase().includes(normCrumb);
      let headerPrefix = '';
      if (!hasBreadcrumb) {
        headerPrefix += `[Contexto: ${breadcrumb}]\n`;
      }
      if (headerInfo) {
        const normHdrSample = headerInfo.slice(0, 30).toLowerCase();
        if (!finalText.toLowerCase().includes(normHdrSample)) {
          headerPrefix += `[Encabezado: ${headerInfo}]\n`;
        }
      }
      if (headerPrefix) {
        finalText = `${headerPrefix}${finalText}`;
      }
    }

    const safePage = Number(pageNum || 1);
    const catPrefix = String(category || 'general').toLowerCase();
    const chunkId = `${catPrefix}:${fileName}#p${safePage}-c${chunkIndex++}`;
    chunks.push({
      id: chunkId,
      fileName,
      category,
      section: breadcrumb || null,
      page: safePage,
      text: finalText,
      tokens: tokenize(finalText)
    });
  };

  const sliceSafeOverlap = (text, maxOverlap) => {
    if (!text || text.length <= maxOverlap) return text || '';
    const rawStart = Math.max(0, text.length - maxOverlap);
    const spaceIdx = text.indexOf(' ', rawStart);
    return spaceIdx !== -1 ? text.slice(spaceIdx + 1).trim() : text.slice(rawStart).trim();
  };

  const allSections = ast?.sections || [];
  const hasNonToc = allSections.some(s => !s.isToc);

  for (let secIdx = 0; secIdx < allSections.length; secIdx++) {
    const section = allSections[secIdx];
    if (section.isToc && hasNonToc) continue;

    const breadcrumb = section.breadcrumb;
    let bufferText = '';
    let bufferPage = section.blocks[0]?.page || section.blocks[0]?.pageStart || 1;

    let sectionHeader = null;
    const matchingHeaderLines = [];
    for (const blk of (section.blocks || []).slice(0, 4)) {
      const raw = (blk.text || blk.header || '').trim();
      if (!raw) continue;
      const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
      for (const l of lines) {
        if (/(?:unidades?\s*cr[ée]dito|c[óo]digo|duraci[óo]n|horas?|t[ée]rmino|semestre|trayecto|tipo:|saberes\b|estrategias\b|recursos\b|art[íi]culo\s+\d+|modalidad)/i.test(l)) {
          matchingHeaderLines.push(l);
        }
      }
      if (matchingHeaderLines.length >= 3) break;
    }
    if (matchingHeaderLines.length > 0) {
      sectionHeader = matchingHeaderLines.slice(0, 4).join(' | ');
      if (sectionHeader.length > 250) sectionHeader = sectionHeader.slice(0, 250);
    }

    const flushBuffer = (keepOverlap = false) => {
      if (!bufferText.trim()) return;
      emitChunk(bufferText, bufferPage, breadcrumb, sectionHeader);
      if (keepOverlap) {
        bufferText = sliceSafeOverlap(bufferText, chunkOverlap);
      } else {
        bufferText = '';
      }
    };

    for (const block of section.blocks) {
      if (block.type === 'paragraph') {
        const pText = block.text.trim();
        if (!pText) continue;

        if (pText.length > targetChunkSize) {
          const sentences = pText.split(/(?<=[.;:])\s+/);
          for (const s of sentences) {
            if (!bufferText) bufferPage = block.page;
            if ((bufferText + ' ' + s).length > targetChunkSize && bufferText.length > 200) {
              flushBuffer(true);
              bufferPage = block.page;
            }
            bufferText = bufferText ? `${bufferText} ${s}` : s;
          }
          continue;
        }

        if (block.page !== bufferPage && bufferText.length > 350) {
          flushBuffer(true);
          bufferPage = block.page;
        } else if (!bufferText) {
          bufferPage = block.page;
        }

        if ((bufferText.length + pText.length) > targetChunkSize && bufferText.length > 200) {
          flushBuffer(true);
          bufferPage = block.page;
        }

        bufferText = bufferText ? `${bufferText}\n\n${pText}` : pText;
        continue;
      }

      if (block.type === 'list') {
        for (let i = 0; i < block.items.length; i++) {
          const item = block.items[i];
          const itemStr = item.text.trim();
          if (!bufferText) bufferPage = item.page;

          if ((bufferText.length + itemStr.length) > targetChunkSize && bufferText.length > 220) {
            flushBuffer(false);
            bufferPage = item.page;
            if (block.leadIn) {
              bufferText = `${block.leadIn}\n${itemStr}`;
            } else {
              bufferText = itemStr;
            }
          } else {
            bufferText = bufferText ? `${bufferText}\n${itemStr}` : itemStr;
          }
        }
        continue;
      }

      if (block.type === 'table') {
        const headerRow = block.header;
        for (let r = 0; r < block.rows.length; r++) {
          const row = block.rows[r];
          const rowStr = row.text.trim();
          if (!bufferText) bufferPage = row.page;

          if ((bufferText.length + rowStr.length) > targetChunkSize && bufferText.length > 220) {
            flushBuffer(false);
            bufferPage = row.page;
            const prefixParts = [];
            if (block.leadIn) prefixParts.push(block.leadIn);
            if (headerRow && headerRow !== rowStr) prefixParts.push(headerRow);
            prefixParts.push(rowStr);
            bufferText = prefixParts.join('\n');
          } else {
            bufferText = bufferText ? `${bufferText}\n${rowStr}` : rowStr;
          }
        }
        continue;
      }
    }

    // Enriquecimiento Padre -> Hijos
    if (breadcrumb && allSections.length >= 4) {
      const prefix = `${breadcrumb} > `;
      const seenChildTitles = new Set();
      const childEntries = [];

      for (let j = secIdx + 1; j < allSections.length; j++) {
        const nextSec = allSections[j];
        if (nextSec.isToc) continue;
        if (!nextSec.breadcrumb || !nextSec.breadcrumb.startsWith(prefix)) {
          break;
        }
        const relCrumb = nextSec.breadcrumb.slice(prefix.length);
        const directChildTitle = relCrumb.split(' > ')[0].trim();
        if (
          !directChildTitle ||
          seenChildTitles.has(directChildTitle) ||
          /^(?:CONTENIDO\s+ANAL[ÍI]TICO|REFERENCIAS(?:\s+BIBLIOGR[ÁA]FICAS)?|BIBLIOGRAF[ÍI]A|EVALUACI[ÓO]N|SABERES|OBSERVACIONES|NOTAS?|Trayecto\s+(?:Inicial|[0-9IVXLCDM]+))$/i.test(directChildTitle)
        ) {
          continue;
        }
        seenChildTitles.add(directChildTitle);
        const childPage = nextSec.blocks[0]?.page || nextSec.blocks[0]?.pageStart || 1;

        const snippetParts = [];
        for (const blk of nextSec.blocks.slice(0, 3)) {
          const rawBlkText = (blk.text || '').trim();
          if (!rawBlkText) continue;
          if (/^(?:CONTENIDO\s+ANAL[ÍI]TICO|Trayecto\s+(?:Inicial|[0-9IVXLCDM]+))$/i.test(rawBlkText)) continue;
          const compactBlk = rawBlkText
            .replace(/^Unidad\s+Curricular:\s*[^:\n]+?(?=\bTipo:|\bUnidades|\bC[óo]digo:|$)/i, '')
            .replace(/Densidad\s+Hora\s+Acad\.\s*HTEA\s+HTEI\s+THTE/gi, '')
            .replace(/Semanal\s+\d+[´'’]?\s*[\d,\s]+/gi, '')
            .replace(/\bSABERES\b[\s\S]*$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (compactBlk) snippetParts.push(compactBlk);
          if (snippetParts.join(' | ').length >= 75) break;
        }
        const snippet = snippetParts.join(' | ').slice(0, 80);
        childEntries.push(
          snippet
            ? `• ${directChildTitle} (Pág. ${childPage}): ${snippet}`
            : `• ${directChildTitle} (Pág. ${childPage})`
        );
      }

      if (childEntries.length >= 2) {
        const shortParentName = breadcrumb.split(' > ').pop();
        const catalogHeader = `Índice estructural de "${shortParentName}":`;
        for (const entry of childEntries) {
          const lineToAdd = bufferText.includes(catalogHeader) ? entry : `${catalogHeader}\n${entry}`;
          if ((bufferText.length + lineToAdd.length) > (targetChunkSize + 160) && bufferText.length > 200) {
            flushBuffer(false);
            bufferText = `${catalogHeader}\n${entry}`;
          } else {
            bufferText = bufferText ? `${bufferText}\n${lineToAdd}` : lineToAdd;
          }
        }
      }
    }

    if (bufferText.trim()) {
      flushBuffer(false);
    }
  }

  return chunks;
}
