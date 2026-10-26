/**
 * Aplica el algoritmo Universal Section Sibling Cohesion (Regla 1 de CRITICAL_RERANK_RULES.md).
 *
 * Si el fragmento ganador (#1) pertenece a una sección o tabla multipágina,
 * recupera toda la secuencia continua de fragmentos hermanos en orden de lectura
 * (page ASC, id ASC) desde la base de datos SQLite, impidiendo que el Reranker
 * trunque la respuesta descartando páginas intermedias.
 *
 * @param {Object} params
 * @param {Object} params.primaryWinner - Fragmento ganador de BM25 o Rerank
 * @param {Array<Object>} params.topApproved - Fragmentos aprobados por el Rerank o búsqueda
 * @param {Object} params.storage - Instancia de SqliteStorage
 * @param {number} [params.maxSectionAllowed=10] - Máximo de fragmentos de la sección ganadora
 * @param {number} [params.maxFinalChunks=12] - Límite total de fragmentos retornados
 * @returns {Array<Object>}
 */
export function applySectionSiblingCohesion({
  primaryWinner,
  topApproved = [],
  storage,
  maxSectionAllowed = 10,
  maxFinalChunks = 12
}) {
  if (!primaryWinner) return topApproved.slice(0, maxFinalChunks);

  if (primaryWinner.section && primaryWinner.document_id && storage) {
    const allSiblings = storage.getSectionSiblings(primaryWinner.document_id, primaryWinner.section);

    if (allSiblings.length > 1) {
      // Ordenar secuencialmente por página y orden de aparición
      allSiblings.sort((a, b) => {
        const pageDiff = (a.page || 0) - (b.page || 0);
        if (pageDiff !== 0) return pageDiff;
        return (a.id || '').localeCompare(b.id || '');
      });

      const sectionSiblings = allSiblings.slice(0, maxSectionAllowed);

      // Reunir otros candidatos aprobados que no pertenecen a esta sección
      const otherApproved = topApproved.filter(
        c => !(c.document_id === primaryWinner.document_id && c.section === primaryWinner.section)
      );

      const maxAllowed = Math.max(maxFinalChunks, sectionSiblings.length);
      return [...sectionSiblings, ...otherApproved].slice(0, maxAllowed);
    }
  }

  return topApproved.slice(0, maxFinalChunks);
}
