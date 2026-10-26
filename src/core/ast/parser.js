/**
 * Parser de Árbol Sintáctico (AST) Documental para RAG.
 *
 * Detecta y clasifica de forma agnóstica en Markdown, DOCX, PDF y TXT:
 *  - Encabezados multinivel (Nivel 1 a 4) por gramática y tipografía.
 *  - Membretes repetitivos superiores/inferiores para limpiar cortes de página.
 *  - Índices / Tablas de contenido (TOC).
 *  - Tablas continuas (pipes y columnas) y listas con oraciones puente (lead-in).
 */

export const DEFAULT_TARGET_CHUNK_SIZE = 1250;
export const DEFAULT_CHUNK_OVERLAP = 220;

export const BULLET_REGEX = /^(?:[•▪◦\-*+]|(?:\([a-z0-9]{1,3}\))|(?:[a-z]\))|(?:[ivx]{1,4}\)))\s+(.+)/i;
export const NUMBERED_LIST_REGEX = /^(\d{1,2})\)\s+(.+)/;
export const PIPE_TABLE_REGEX = /^\|.*\|$/;
export const MD_TABLE_SEP_REGEX = /^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|$/;

/**
 * Normaliza una línea para comparar si es un membrete repetitivo entre páginas.
 * @param {string} line
 * @returns {string}
 */
export function normalizeHeaderFooterCandidate(line) {
  return line
    .toLowerCase()
    .replace(/\b\d+\b/g, '#') // Ignorar números de página variables
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detecta estadísticamente líneas de membrete superior/inferior que se repiten en >= 25% de las páginas.
 * @param {Array<{ num: number, text: string }>} pages
 * @returns {Set<string>}
 */
export function detectRepeatingHeadersFooters(pages) {
  const repeating = new Set();
  if (!Array.isArray(pages) || pages.length < 4) return repeating;

  const counts = new Map();
  for (const page of pages) {
    const lines = (page.text || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    // Inspeccionar primeras 3 y últimas 3 líneas de cada página
    const edgeLines = new Set([
      ...lines.slice(0, 3),
      ...lines.slice(Math.max(0, lines.length - 3))
    ]);

    for (const l of edgeLines) {
      if (l.length < 5 || l.length > 180) continue;
      // No eliminar marcadores estructurales reales aunque se repitan
      if (/^(?:CAP[ÍI]TULO|T[ÍI]TULO|SECCI[ÓO]N|ART[ÍI]CULO|UNIDAD\s+CURRICULAR|CONTENIDO\s+ANAL[ÍI]TICO|TRAYECTO)\b/i.test(l)) {
        continue;
      }
      const norm = normalizeHeaderFooterCandidate(l);
      counts.set(norm, (counts.get(norm) || 0) + 1);
    }
  }

  const threshold = Math.max(3, Math.floor(pages.length * 0.25));
  for (const [norm, count] of counts.entries()) {
    if (count >= threshold) {
      repeating.add(norm);
    }
  }
  return repeating;
}

/**
 * Analiza estadísticamente el documento para descubrir etiquetas y prefijos recurrentes.
 * @param {Array<{ num: number, text: string }>} pages
 * @returns {{ repeatingUppercaseLabels: Set<string>, repeatingEntityKeys: Set<string> }}
 */
export function detectRepeatingTemplateStats(pages) {
  const repeatingUppercaseLabels = new Set();
  const repeatingEntityKeys = new Set();
  if (!Array.isArray(pages) || pages.length < 6) {
    return { repeatingUppercaseLabels, repeatingEntityKeys };
  }

  const upperPageCounts = new Map();
  const keyPageCounts = new Map();
  const ignoredMetaKeys = /^(?:tipo|c[óo]digo|duraci[óo]n|unidades\s+cr[ée]dito|cr[ée]ditos|horas?|densidad|htea|htei|thte|fecha|p[áa]gina|autor(?:es)?|versi[óo]n|requisitos?|prelaci[óo]n)$/i;

  for (const page of pages) {
    const lines = (page.text || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    const seenUpperOnPage = new Set();
    const seenKeysOnPage = new Set();

    lines.forEach((line, idx) => {
      const unwrapped = line.replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
      if (unwrapped.length < 4 || unwrapped.length > 85) return;

      const letters = unwrapped.replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '');
      if (
        letters.length >= 4 &&
        letters === letters.toUpperCase() &&
        !/^(?:CAP[ÍI]TULO|T[ÍI]TULO|SECCI[ÓO]N|PARTE|M[ÓO]DULO|LIBRO|ANEXO|ART[ÍI]CULO)\b/i.test(unwrapped)
      ) {
        const normUpper = unwrapped.replace(/:$/, '').replace(/\s+/g, ' ').toUpperCase();
        seenUpperOnPage.add(normUpper);
      }

      if (idx <= 6) {
        const kvMatch = unwrapped.match(/^([A-ZÁÉÍÓÚÑ][a-záéíóúñA-ZÁÉÍÓÚÑ\s]{2,28}):\s+(.{3,90})$/);
        if (kvMatch) {
          const keyName = kvMatch[1].trim().replace(/\s+/g, ' ');
          if (!ignoredMetaKeys.test(keyName) && keyName.split(' ').length <= 4) {
            seenKeysOnPage.add(keyName.toLowerCase());
          }
        }
      }
    });

    for (const u of seenUpperOnPage) {
      upperPageCounts.set(u, (upperPageCounts.get(u) || 0) + 1);
    }
    for (const k of seenKeysOnPage) {
      keyPageCounts.set(k, (keyPageCounts.get(k) || 0) + 1);
    }
  }

  for (const [u, count] of upperPageCounts.entries()) {
    if (count >= 3) repeatingUppercaseLabels.add(u);
  }
  for (const [k, count] of keyPageCounts.entries()) {
    if (count >= 3) repeatingEntityKeys.add(k);
  }

  return { repeatingUppercaseLabels, repeatingEntityKeys };
}

/**
 * Determina si una página corresponde a un Índice / Tabla de Contenido (TOC).
 * @param {string[]} lines
 * @returns {boolean}
 */
export function isTableOfContentsPage(lines) {
  if (!lines || lines.length < 4) return false;
  const sample = lines.slice(0, 40);
  const joinedTop = sample.slice(0, 6).join(' ');

  if (/\b(?:[ÍI]NDICE\s+GENERAL|TABLA\s+DE\s+CONTENIDO|SUMARIO|[ÍI]NDICE)\b/i.test(joinedTop)) {
    return true;
  }

  let dotLeaderCount = 0;
  let standaloneNumberLines = 0;
  let RomanPageNumAtTop = /^[ivxlcdm]{1,5}$/i.test(lines[0]?.trim() || '');

  for (const line of sample) {
    const t = line.trim();
    if (/\.{4,}\s*\d+$/.test(t)) dotLeaderCount++;
    if (/^\d{1,3}$/.test(t)) standaloneNumberLines++;
  }

  if (dotLeaderCount >= 3) return true;
  if (standaloneNumberLines >= 6 && (RomanPageNumAtTop || standaloneNumberLines / sample.length >= 0.22)) {
    return true;
  }
  return false;
}

/**
 * Clasifica si una línea es un encabezado estructural y su nivel jerárquico (1..4).
 * @param {string} line
 * @param {Object} [context]
 * @returns {{ level: number, title: string, inlineBody?: boolean } | null}
 */
export function classifyHeadingLine(line, {
  prevBlank = true,
  repeatingUppercaseLabels = null,
  repeatingEntityKeys = null
} = {}) {
  if (!line || typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 160) return null;

  // Ignorar líneas de índice con puntos suspensivos
  if (/\.{4,}\s*\d*$/.test(trimmed)) return null;

  // 1. Encabezados explícitos Markdown (# a ######)
  const mdMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
  if (mdMatch) {
    const hashes = mdMatch[1].length;
    const cleanTitle = mdMatch[2].replace(/\*+/g, '').trim();
    if (cleanTitle.length > 0) {
      return { level: Math.min(4, hashes), title: cleanTitle.slice(0, 110) };
    }
  }

  const unwrapped = trimmed.replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1').trim();
  const wasFullyBold = unwrapped !== trimmed;

  // 2. Entidades curriculares o fichas técnicas
  const ucMatch = unwrapped.match(/^Unidad\s+Curricular:\s*(.+)$/i);
  if (ucMatch) {
    const cleanName = ucMatch[1].replace(/\bTipo:.*$/i, '').replace(/\bC[óo]digo:.*$/i, '').trim();
    return { level: 3, title: `Unidad Curricular: ${cleanName.slice(0, 85)}` };
  }

  if (repeatingEntityKeys && repeatingEntityKeys.size > 0) {
    const kvMatch = unwrapped.match(/^([A-ZÁÉÍÓÚÑ][a-záéíóúñA-ZÁÉÍÓÚÑ\s]{2,28}):\s+(.{3,90})$/);
    if (kvMatch) {
      const keyNorm = kvMatch[1].trim().replace(/\s+/g, ' ').toLowerCase();
      if (repeatingEntityKeys.has(keyNorm)) {
        const valClean = kvMatch[2].replace(/\bTipo:.*$/i, '').replace(/\bC[óo]digo:.*$/i, '').trim();
        return { level: 3, title: `${kvMatch[1].trim()}: ${valClean.slice(0, 85)}` };
      }
    }
  }

  // Ignorar cintillos de plantilla
  if (/^(?:CONTENIDO\s+ANAL[ÍI]TICO|CONTENIDO\s+SIN[ÓO]PTICO|SINOPSIS\s+DE\s+CONTENIDO|REFERENCIAS(?:\s+BIBLIOGR[ÁA]FICAS)?|BIBLIOGRAF[ÍI]A|EVALUACI[ÓO]N|SABERES(?:\s+ESTRATEGIAS(?:\s+RECURSOS)?)?|ESTRATEGIAS(?:\s+PEDAG[ÓO]GICAS)?|OBSERVACIONES|NOTAS?)$/i.test(unwrapped)) {
    return null;
  }
  if (repeatingUppercaseLabels && repeatingUppercaseLabels.size > 0) {
    const normUpper = unwrapped.replace(/:$/, '').replace(/\s+/g, ' ').toUpperCase();
    if (repeatingUppercaseLabels.has(normUpper)) {
      return null;
    }
  }

  // 3. Divisiones Mayores (Nivel 1): CAPÍTULO, TÍTULO, PARTE, MÓDULO, LIBRO
  const majorMatch = unwrapped.match(/^(CAP[ÍI]TULO|T[ÍI]TULO|PARTE|M[ÓO]DULO|LIBRO)\s+([0-9IVXLCDM]+|[A-Z]|PRIMERO|SEGUNDO|TERCERO|CUARTO|QUINTO|[ÚU]NICO)(?:[:\.\s\-]+(.*))?$/i);
  if (majorMatch) {
    const tipo = majorMatch[1].toUpperCase();
    const num = majorMatch[2].toUpperCase();
    const resto = (majorMatch[3] || '').trim().slice(0, 85);
    return { level: 1, title: resto ? `${tipo} ${num}: ${resto}` : `${tipo} ${num}` };
  }

  // 4. Divisiones Intermedias (Nivel 2): SECCIÓN, ANEXO, DISPOSICIÓN
  const secMatch = unwrapped.match(/^(SECCI[ÓO]N|ANEXO|DISPOSICI[ÓO]N(?:ES)?)\s+([0-9IVXLCDM]+|[A-Z]|PRIMERA|SEGUNDA|TERCERA|FINAL(?:ES)?|TRANSITORIA(?:S)?|[ÚU]NICA)(?:[:\.\s\-]+(.*))?$/i);
  if (secMatch) {
    const tipo = secMatch[1].toUpperCase();
    const num = secMatch[2].toUpperCase();
    const resto = (secMatch[3] || '').trim().slice(0, 85);
    return { level: 2, title: resto ? `${tipo} ${num}: ${resto}` : `${tipo} ${num}` };
  }

  // 5. Artículos, Cláusulas y Parágrafos (Nivel 4)
  const artMatch = unwrapped.match(/^(ART[ÍI]CULO|CL[ÁA]USULA|PAR[ÁA]GRAFO)\s+([0-9]+|[ÚU]NICO|PRIMERO|SEGUNDO|UNO|DOS)[\s:.\-]+(.+)$/i);
  if (artMatch) {
    const tipo = artMatch[1].charAt(0).toUpperCase() + artMatch[1].slice(1).toLowerCase();
    const num = artMatch[2];
    const snippet = artMatch[3].replace(/\*+/g, '').trim().slice(0, 65);
    return { level: 4, title: `${tipo} ${num}: ${snippet}`, inlineBody: true };
  }

  // 6. Numeración Jerárquica Decimal (ej. "2.1 Enfoque...", "1.2.3 Subtítulo")
  const numOutlineMatch = unwrapped.match(/^(\d{1,2}(?:\.\d{1,2})+)\.?\s+([A-ZÁÉÍÓÚÑ][^\n\r]{2,95})$/);
  if (numOutlineMatch) {
    const numStr = numOutlineMatch[1];
    const titleText = numOutlineMatch[2].trim();
    if (!/[.;]$/.test(titleText) || wasFullyBold) {
      const depth = numStr.split('.').length;
      return { level: depth === 2 ? 2 : 3, title: `${numStr} ${titleText}` };
    }
  }

  // 7. Sub-literales compuestos (ej. "d.3.) Trayecto III")
  const alphaSubMatch = unwrapped.match(/^([a-z]\.\d+\.?\)?)\s+([A-ZÁÉÍÓÚÑ][^\n\r]{2,95})$/i);
  if (alphaSubMatch) {
    return { level: 4, title: `${alphaSubMatch[1]} ${alphaSubMatch[2].trim()}` };
  }

  // 8. Literales de sección cortos (ej. "d) Competencias profesionales por trayecto")
  const letterSectionMatch = unwrapped.match(/^([a-f])\)\s+([A-ZÁÉÍÓÚÑ][^\n\r]{3,90})$/);
  if (letterSectionMatch) {
    const body = letterSectionMatch[2].trim();
    if (!/\.$/.test(body) && body.split(/\s+/).length <= 14) {
      return { level: 3, title: `${letterSectionMatch[1]}) ${body.replace(/:$/, '')}` };
    }
  }

  // 9. Encabezado de Trayecto / Semestre / Trimestre
  const trayectoStandalone = unwrapped.match(/^(Trayecto\s+(?:Inicial|[0-9IVXLCDM]+))(?:\s*[:\-–]\s*(.{1,60}))?$/i);
  if (trayectoStandalone) {
    const base = trayectoStandalone[1].trim();
    const extra = trayectoStandalone[2] ? `: ${trayectoStandalone[2].trim()}` : '';
    return { level: 4, title: `${base}${extra}` };
  }

  // 9.b Oraciones puente introductorias
  const bridgeMatch = unwrapped.match(/(?:^|\.\s+)(?:a\s+continuaci[óo]n|seguidamente)\s+se\s+(?:presentan?|muestran?|describen?|detallan?)\s+(?:las\s+|los\s+|el\s+|la\s+)?(.+?)(?:,\s*sin\s+embargo|,|;|\.|$)/i);
  if (bridgeMatch && bridgeMatch[1]) {
    const topic = bridgeMatch[1].trim();
    if (/\b(?:electivas?|unidades\s+curriculares|matriz\s+curricular|malla\s+curricular|lineamientos|programas?\s+anal[íi]ticos?|requisitos|normativas?|disposiciones)\b/i.test(topic)) {
      const cleanTopic = topic.charAt(0).toUpperCase() + topic.slice(1);
      return { level: 2, title: cleanTopic.slice(0, 95), inlineBody: true };
    }
  }

  // 10. Heurística tipográfica: mayúsculas sostenidas o negritas autónomas
  if (prevBlank && unwrapped.length >= 4 && unwrapped.length <= 80 && !/[.;,]$/.test(unwrapped)) {
    const letters = unwrapped.replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '');
    if (letters.length >= 4) {
      const isAllCaps = letters === letters.toUpperCase();
      const wordCount = unwrapped.split(/\s+/).length;
      if ((isAllCaps || wasFullyBold) && wordCount <= 12) {
        return { level: isAllCaps ? 2 : 3, title: unwrapped.replace(/:$/, '') };
      }
    }
  }

  return null;
}

/**
 * Detecta si una línea pertenece a una fila de tabla.
 * @param {string} line
 * @returns {boolean}
 */
export function isTableRowLine(line) {
  if (!line) return false;
  const t = line.trim();
  if (PIPE_TABLE_REGEX.test(t)) return true;
  const multiSpaceCols = t.split(/\t|\s{3,}/).filter(Boolean);
  return multiSpaceCols.length >= 3 && t.length <= 160;
}

/**
 * Construye el Árbol Sintáctico (AST) continuo a partir de las páginas del documento.
 * @param {Array<{ num: number, text: string }>} pages
 * @param {Object} [meta]
 * @returns {{ sections: Array<Object>, meta: Object }}
 */
export function buildDocumentAST(pages, meta = {}) {
  const repeatingHeaders = detectRepeatingHeadersFooters(pages);
  const { repeatingUppercaseLabels, repeatingEntityKeys } = detectRepeatingTemplateStats(pages);
  const totalPagesCount = Array.isArray(pages) ? pages.length : 0;

  const activeHeadings = {};
  const getBreadcrumb = () => {
    const levels = Object.keys(activeHeadings).map(Number).sort((a, b) => a - b);
    return levels.length > 0 ? levels.map(l => activeHeadings[l]).join(' > ') : null;
  };

  const sections = [];
  let currentSection = {
    breadcrumb: null,
    isToc: false,
    blocks: []
  };
  sections.push(currentSection);

  const startNewSection = (breadcrumb, isToc = false) => {
    const hasSubstantiveBlocks = currentSection.blocks.some(b => !b.isHeadingLine);
    if (!hasSubstantiveBlocks && !currentSection.isToc && !isToc) {
      currentSection.breadcrumb = breadcrumb;
      currentSection.isToc = isToc;
      return;
    }
    currentSection = {
      breadcrumb,
      isToc,
      blocks: []
    };
    sections.push(currentSection);
  };

  for (const page of (pages || [])) {
    const pageNum = Number(page.num || 1);
    const rawText = (page.text || '')
      .replace(/\r\n/g, '\n')
      .replace(/(\w)-\n(\w)/g, '$1$2'); // Unir palabras cortadas por guion

    const rawLines = rawText.split('\n');
    const nonEmptyLines = rawLines.map(l => l.trim()).filter(Boolean);
    if (nonEmptyLines.length === 0) continue;

    const pageIsToc = isTableOfContentsPage(nonEmptyLines);
    if (pageIsToc) {
      const tocText = nonEmptyLines.join('\n');
      sections.push({
        breadcrumb: 'Índice General / Tabla de Contenido',
        isToc: true,
        blocks: [{ type: 'paragraph', text: tocText, page: pageNum, isLeadIn: false }]
      });
      currentSection = {
        breadcrumb: getBreadcrumb(),
        isToc: false,
        blocks: []
      };
      sections.push(currentSection);
      continue;
    }

    let prevBlank = true;

    // Detectar si la página es separadora
    const cleanPageLines = nonEmptyLines.filter((l, i) => {
      const edge = i <= 1 || i >= nonEmptyLines.length - 2;
      if (edge && /^(?:p[áa]g(?:ina)?\.?\s*)?\d{1,4}$/i.test(l)) return false;
      if (edge && repeatingHeaders.has(normalizeHeaderFooterCandidate(l))) return false;
      return true;
    });
    const cleanPageText = cleanPageLines.join(' ').trim();
    const isSeparatorPage =
      totalPagesCount >= 6 &&
      pageNum > 2 &&
      cleanPageLines.length >= 1 &&
      cleanPageLines.length <= 6 &&
      cleanPageText.length >= 40 &&
      cleanPageText.length <= 420 &&
      !cleanPageLines.some(l => BULLET_REGEX.test(l) || NUMBERED_LIST_REGEX.test(l) || isTableRowLine(l));
    let separatorPagePromoted = false;

    for (let idx = 0; idx < rawLines.length; idx++) {
      const line = rawLines[idx].trim();
      if (!line) {
        prevBlank = true;
        continue;
      }

      const isEdgeLine = idx <= 2 || idx >= rawLines.length - 3;
      if (isEdgeLine && /^(?:p[áa]g(?:ina)?\.?\s*)?\d{1,4}$/i.test(line)) {
        continue;
      }
      if (isEdgeLine && repeatingHeaders.has(normalizeHeaderFooterCandidate(line))) {
        continue;
      }
      if (/^CONTENIDO\s+ANAL[ÍIÏ]TICO$/i.test(line)) {
        continue;
      }

      let heading = classifyHeadingLine(line, {
        prevBlank,
        repeatingUppercaseLabels,
        repeatingEntityKeys
      });
      if (!heading && isSeparatorPage && !separatorPagePromoted) {
        const firstClause = cleanPageText.split(/[,;.:]/)[0].trim();
        if (firstClause.length >= 8) {
          heading = {
            level: 2,
            title: firstClause.slice(0, 95),
            inlineBody: true
          };
        }
      }

      if (heading) {
        separatorPagePromoted = true;
        if (
          heading.level === 3 &&
          /^Unidad\s+Curricular:/i.test(heading.title) &&
          activeHeadings[4] &&
          /^Trayecto\s+/i.test(activeHeadings[4])
        ) {
          heading.title = `${activeHeadings[4]} - ${heading.title}`;
        }

        activeHeadings[heading.level] = heading.title;
        for (const lvl of Object.keys(activeHeadings)) {
          if (Number(lvl) > heading.level) {
            delete activeHeadings[lvl];
          }
        }
        startNewSection(getBreadcrumb(), false);

        currentSection.blocks.push({
          type: 'paragraph',
          text: line.replace(/^#{1,6}\s+/, ''),
          page: pageNum,
          isLeadIn: !heading.inlineBody,
          isHeadingLine: !heading.inlineBody
        });
        prevBlank = false;
        continue;
      }

      if (isTableRowLine(line)) {
        if (MD_TABLE_SEP_REGEX.test(line)) {
          prevBlank = false;
          continue;
        }
        const lastBlock = currentSection.blocks[currentSection.blocks.length - 1];
        if (lastBlock && lastBlock.type === 'table') {
          lastBlock.rows.push({ text: line, page: pageNum });
          lastBlock.pageEnd = pageNum;
        } else {
          let leadIn = null;
          if (lastBlock && lastBlock.type === 'paragraph' && (lastBlock.isLeadIn || lastBlock.isHeadingLine)) {
            const linesOfBlock = lastBlock.text.split('\n').map(l => l.trim()).filter(Boolean);
            const candidate = linesOfBlock[linesOfBlock.length - 1] || '';
            leadIn = candidate.length <= 200 ? candidate : candidate.slice(-200);
          }
          currentSection.blocks.push({
            type: 'table',
            leadIn,
            header: line,
            rows: [{ text: line, page: pageNum }],
            pageStart: pageNum,
            pageEnd: pageNum
          });
        }
        prevBlank = false;
        continue;
      }

      const bulletMatch = line.match(BULLET_REGEX) || line.match(NUMBERED_LIST_REGEX);
      if (bulletMatch) {
        const lastBlock = currentSection.blocks[currentSection.blocks.length - 1];
        if (lastBlock && lastBlock.type === 'list') {
          lastBlock.items.push({ text: line, page: pageNum });
          lastBlock.pageEnd = pageNum;
        } else {
          let leadIn = null;
          if (lastBlock && lastBlock.type === 'paragraph' && (lastBlock.isLeadIn || lastBlock.isHeadingLine)) {
            const linesOfBlock = lastBlock.text.split('\n').map(l => l.trim()).filter(Boolean);
            const candidate = linesOfBlock[linesOfBlock.length - 1] || '';
            leadIn = candidate.length <= 200 ? candidate : candidate.slice(-200);
          }
          currentSection.blocks.push({
            type: 'list',
            leadIn,
            items: [{ text: line, page: pageNum }],
            pageStart: pageNum,
            pageEnd: pageNum
          });
        }
        prevBlank = false;
        continue;
      }

      const lastBlock = currentSection.blocks[currentSection.blocks.length - 1];
      const isLeadIn = /:\s*$/.test(line) && line.length <= 160;

      if (!prevBlank && lastBlock && lastBlock.type === 'list' && lastBlock.items.length > 0 && !isLeadIn) {
        const lastItem = lastBlock.items[lastBlock.items.length - 1];
        lastItem.text = `${lastItem.text} ${line}`;
        lastBlock.pageEnd = pageNum;
        prevBlank = false;
        continue;
      }

      if (!prevBlank && lastBlock && lastBlock.type === 'paragraph' && !lastBlock.isHeadingLine && !lastBlock.isLeadIn && lastBlock.page === pageNum) {
        lastBlock.text = `${lastBlock.text}\n${line}`;
        lastBlock.isLeadIn = isLeadIn;
      } else {
        currentSection.blocks.push({
          type: 'paragraph',
          text: line,
          page: pageNum,
          isLeadIn
        });
      }
      prevBlank = false;
    }
  }

  return {
    sections: sections.filter(s => s.blocks.length > 0),
    meta
  };
}
