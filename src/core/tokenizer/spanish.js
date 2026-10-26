/**
 * Tokenizador y Stemmer ligero adaptado para español y documentos normativos/técnicos.
 * Conserva números (artículos, códigos, porcentajes), siglas y números romanos (I, II, III).
 */

export const SPANISH_STOPWORDS = new Set([
  'de', 'la', 'que', 'el', 'en', 'y', 'a', 'los', 'del', 'se', 'las', 'por', 'un', 'para',
  'con', 'no', 'una', 'su', 'al', 'lo', 'como', 'mas', 'pero', 'sus', 'le', 'ya', 'o',
  'este', 'si', 'porque', 'esta', 'son', 'entre', 'cuando', 'muy', 'sin', 'sobre',
  'ser', 'tiene', 'tambien', 'me', 'hasta', 'hay', 'donde', 'quien', 'desde', 'todo',
  'nos', 'durante', 'todos', 'uno', 'les', 'ni', 'contra', 'otros', 'ese', 'eso', 'ante',
  'ellos', 'e', 'esto', 'mi', 'antes', 'algunos', 'unos', 'yo', 'otro', 'otras',
  'otra', 'tanto', 'esa', 'estos', 'mucho', 'quienes', 'nada', 'muchos', 'cual',
  'sea', 'poco', 'ella', 'estar', 'haber', 'estas', 'estaba', 'estamos', 'fue', 'fueron'
]);

export const ALLOWED_SHORT_TOKENS = new Set(['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'uc', 'ti', 'ci', 'ts']);

/**
 * Stemmer ligero para español (reduce plurales para mejorar el recall léxico).
 * @param {string} word
 * @returns {string}
 */
export function lightSpanishStem(word) {
  if (!word || word.length <= 3 || /^\d+$/.test(word)) return word;
  // Plurales en -ciones / -siones -> -cion / -sion
  if (word.endsWith('ciones')) return word.slice(0, -2);
  if (word.endsWith('siones')) return word.slice(0, -2);
  // Plurales en -ces -> -z (jueces -> juez, luces -> luz, veces -> vez)
  if (word.endsWith('ces') && word.length > 4) return word.slice(0, -3) + 'z';
  // Plurales en -des -> -d (unidades -> unidad, actividades -> actividad)
  if (word.endsWith('des') && word.length > 5) return word.slice(0, -2);
  // Plurales en -res -> -r (profesores -> profesor, saberes -> saber)
  if (word.endsWith('res') && word.length > 5) return word.slice(0, -2);
  // Plurales en -nes -> -n (examenes -> examen, ordenes -> orden)
  if (word.endsWith('nes') && word.length > 5) return word.slice(0, -2);
  // Plurales en -les -> -l (generales -> general, iniciales -> inicial)
  if (word.endsWith('les') && word.length > 5) return word.slice(0, -2);
  // Plurales en -ses -> -s (meses -> mes, paises -> pais)
  if (word.endsWith('ses') && word.length > 4) return word.slice(0, -2);
  // Plurales en vocal + s (estudiantes -> estudiante, materias -> materia)
  if (/[aeiou]s$/.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Normaliza y tokeniza un texto en español.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // Quitar diacríticos
    .replace(/[^a-z0-9\s]/g, ' ')     // Signos de puntuación a espacios
    .split(/\s+/)
    .filter(t => {
      if (!t || SPANISH_STOPWORDS.has(t)) return false;
      if (/^\d+$/.test(t)) return true; // Números (15, 75, etc.)
      if (ALLOWED_SHORT_TOKENS.has(t)) return true; // Siglas y romanos
      return t.length > 2;
    })
    .map(lightSpanishStem);
}
