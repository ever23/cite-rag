/**
 * Gate 3: Verificación determinista de citas literales (Grounding).
 *
 * Valida en código JavaScript (cero llamadas a IA) que las citas textuales
 * devueltas por el generador existan realmente dentro de los fragmentos provistos.
 * Si el modelo inventa citas o alucina, la respuesta es abortada con abstención.
 */

/**
 * Normaliza cadenas para comparación tolerante de citas literales.
 * @param {string} text
 * @returns {string}
 */
export function normalizeForMatch(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/(\w)-\s*\n\s*(\w)/g, '$1$2') // Unir palabras con corte de línea y guion
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')       // Quitar tildes
    .replace(/[^a-z0-9\s]/g, ' ')          // Quitar signos de puntuación
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Comprueba si una cita textual coincide con un fragmento.
 * @param {string} rawCita
 * @param {string} normCita
 * @param {Object} chunkObj
 * @returns {boolean}
 */
export function checkCitationMatch(rawCita, normCita, chunkObj) {
  if (!chunkObj || !chunkObj.text) return false;
  const normChunkText = normalizeForMatch(chunkObj.text);

  // 1. Coincidencia literal exacta normalizada
  if (normChunkText.includes(normCita)) return true;

  // 2. Proporción mínima de vocabulario sustantivo (>= 75%)
  const sigWords = normCita.split(' ').filter(w => w.length > 3);
  if (sigWords.length >= 4) {
    const matchedWords = sigWords.filter(w => normChunkText.includes(w));
    if (matchedWords.length / sigWords.length < 0.75) {
      return false;
    }
  }

  // 3. Soporte para citas con elipsis ("...")
  if (typeof rawCita === 'string' && (rawCita.includes('...') || rawCita.includes('…'))) {
    const parts = rawCita
      .split(/\.{3,}|…/)
      .map(p => normalizeForMatch(p))
      .filter(p => p.length >= 12);
    if (parts.length > 0 && parts.every(p => normChunkText.includes(p))) {
      return true;
    }
  }

  // 4. Coincidencia de ventana larga (prefijo + sufijo de 25 caracteres)
  if (normCita.length > 35) {
    const start = normCita.substring(0, 25);
    const end = normCita.slice(-25);
    if (normChunkText.includes(start) && normChunkText.includes(end)) return true;
  }

  return false;
}

/**
 * Verifica deterministamente todas las citas reportadas por el modelo frente a los fragmentos.
 * @param {Array<{ chunk_id?: string, texto_literal: string } | string>} citas
 * @param {Array<Object>} finalChunks
 * @returns {{ valido: boolean, citasValidadas: Array<Object> }}
 */
export function verificarGrounding(citas = [], finalChunks = []) {
  const chunksById = new Map((finalChunks || []).map(c => [c.id, c]));
  const citasValidadas = [];

  for (const rawCita of (citas || [])) {
    const textoLiteral = typeof rawCita === 'string' ? rawCita : rawCita?.texto_literal;
    const chunkId = typeof rawCita === 'object' ? rawCita?.chunk_id : null;
    const normCita = normalizeForMatch(textoLiteral);
    if (normCita.length < 8) continue;

    let matchedChunk = chunkId ? chunksById.get(chunkId) : null;
    let esCoincidente = false;

    if (checkCitationMatch(textoLiteral, normCita, matchedChunk)) {
      esCoincidente = true;
    } else {
      for (const candidateChunk of (finalChunks || [])) {
        if (checkCitationMatch(textoLiteral, normCita, candidateChunk)) {
          matchedChunk = candidateChunk;
          esCoincidente = true;
          break;
        }
      }
    }

    if (esCoincidente && matchedChunk) {
      citasValidadas.push({
        chunk_id: matchedChunk.id,
        texto_literal: textoLiteral,
        fileName: matchedChunk.file_name || matchedChunk.fileName,
        categoria: matchedChunk.category,
        pagina: matchedChunk.page
      });
    }
  }

  return {
    valido: citasValidadas.length > 0,
    citasValidadas
  };
}
