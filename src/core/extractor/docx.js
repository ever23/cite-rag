import fs from 'fs';
import mammoth from 'mammoth';

/**
 * Decodifica entidades HTML básicas generadas por mammoth.
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

/**
 * Convierte el HTML generado por Mammoth (.docx) en Markdown estructurado
 * compatible con el AST (encabezados #, tablas | col |, listas • y negritas **).
 * @param {string} html
 * @returns {string}
 */
export function docxHtmlToStructuredText(html) {
  if (!html || typeof html !== 'string') return '';

  let out = html;

  // 1. Tablas HTML a formato Markdown pipes |
  out = out.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner) => {
    const rows = [];
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableInner)) !== null) {
      const cells = [];
      const cellRegex = /<(th|td)[^>]*>([\s\S]*?)<\/\1>/gi;
      let cellMatch;
      while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
        const cellText = decodeHtmlEntities(
          cellMatch[2]
            .replace(/<\/p>|<br\s*\/?>/gi, ' ')
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        );
        cells.push(cellText);
      }
      if (cells.some(c => c.length > 0)) {
        rows.push(`| ${cells.join(' | ')} |`);
      }
    }
    if (rows.length === 0) return '';
    return `\n\n${rows.join('\n')}\n\n`;
  });

  // 2. Encabezados <h1>..<h6> a #..######
  out = out.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
    const hashes = '#'.repeat(Number(level));
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    return clean ? `\n\n${hashes} ${clean}\n\n` : '';
  });

  // 3. Párrafos que son títulos en negrita (<p><strong>Título</strong></p>)
  out = out.replace(/<p[^>]*>\s*<(strong|b)>([\s\S]*?)<\/\1>\s*<\/p>/gi, (_, _tag, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    if (!clean) return '';
    if (clean.length <= 100 && !/[.;]$/.test(clean)) {
      return `\n\n### ${clean}\n\n`;
    }
    return `\n\n**${clean}**\n\n`;
  });

  // 4. Ítems de lista <li> a viñetas •
  out = out.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
    const clean = decodeHtmlEntities(
      inner
        .replace(/<\/p>|<br\s*\/?>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    );
    return clean ? `\n• ${clean}` : '';
  });

  // 5. Negritas inline
  out = out.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    return clean ? ` **${clean}** ` : '';
  });

  // 6. Cursivas inline
  out = out.replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    return clean ? ` *${clean}* ` : '';
  });

  // 7. Párrafos normales
  out = out.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').trim());
    return clean ? `\n\n${clean}\n\n` : '\n';
  });

  // 8. Limpiar tags HTML restantes
  out = decodeHtmlEntities(out.replace(/<[^>]+>/g, ' '));

  return out
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extrae texto estructurado desde un archivo .docx
 * @param {string} filePath
 * @returns {Promise<Array<{ num: number, text: string }>>}
 */
export async function extractDocx(filePath) {
  const result = await mammoth.convertToHtml({ path: filePath });
  const structuredText = docxHtmlToStructuredText(result.value || '');
  return [{ num: 1, text: structuredText }];
}
