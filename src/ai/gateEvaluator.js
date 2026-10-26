/**
 * Gate 1 (Léxico) y Gate 2 (Rerank Semántico con Fallback Determinista).
 * Cumple con las Reglas 2, 3 y 5 de CRITICAL_RERANK_RULES.md.
 */

export const DEFAULT_RERANK_SYSTEM_PROMPT = `Eres un evaluador de relevancia semántica para un sistema RAG institucional.
Tu tarea es evaluar objetivamente qué tan relevante es cada pasaje frente a la consulta del usuario.
Asigna una nota de relevancia de 0 a 10 y responde_directamente: true si el pasaje contiene la respuesta concreta.
Responde ÚNICAMENTE un array JSON con la estructura:
[
  { "chunk_id": string, "relevancia": number (0-10), "responde_directamente": boolean, "motivo": string }
]`;

/**
 * Evalúa los candidatos en Gate 2 con soporte agnóstico de LLM y fallback determinista.
 *
 * @param {Object} params
 * @param {string} params.query - Consulta del usuario
 * @param {Array<Object>} params.candidatos - Fragmentos recuperados por BM25
 * @param {Function|Object|null} params.llm - Adaptador de LLM (función o { rerank, generate })
 * @param {number} [params.minRerank=6] - Nota mínima para aprobar
 * @returns {Promise<{ approved: Array<Object>, evaluations: Array<Object>, usedFallback: boolean }>}
 */
export async function evaluateGate2Rerank({
  query,
  candidatos = [],
  llm = null,
  minRerank = 6
}) {
  if (!candidatos || candidatos.length === 0) {
    return { approved: [], evaluations: [], usedFallback: false };
  }

  // Si no hay adaptador de LLM (Modo Puro), se aprueban todos ordenados por BM25
  if (!llm) {
    const evaluations = candidatos.map((c, index) => ({
      chunk_id: c.id,
      relevancia: Math.max(10 - index, 5),
      responde_directamente: index === 0,
      motivo: 'Modo puro sin IA (ranking BM25)'
    }));
    const approved = candidatos.map((c, i) => ({ ...c, relevancia: evaluations[i].relevancia }));
    return { approved, evaluations, usedFallback: false };
  }

  let evaluations = [];
  let usedFallback = false;

  try {
    if (typeof llm === 'function') {
      const contextBlock = candidatos.map((c, i) =>
        `--- PASAJE [${i + 1}] ID: ${c.id} (Doc: ${c.file_name || c.fileName}, Pág: ${c.page}) ---\n${c.text}`
      ).join('\n\n');

      const prompt = `CONSULTA DEL USUARIO:\n"${query}"\n\nPASAJES CANDIDATOS:\n${contextBlock}\n\nDevuelve el array JSON evaluando cada pasaje:`;
      const rawResponse = await llm(prompt, {
        type: 'rerank',
        systemPrompt: DEFAULT_RERANK_SYSTEM_PROMPT
      });

      // Parsear JSON limpiando posibles bloques de código Markdown
      const jsonMatch = typeof rawResponse === 'string'
        ? rawResponse.replace(/```(?:json)?/gi, '').trim()
        : JSON.stringify(rawResponse);
      evaluations = JSON.parse(jsonMatch);
    } else if (typeof llm?.rerank === 'function') {
      evaluations = await llm.rerank(query, candidatos);
    } else {
      throw new Error('El adaptador llm no implementa una función ejecutable ni el método rerank()');
    }

    if (!Array.isArray(evaluations)) {
      throw new Error('La respuesta del reranker no es un array JSON válido');
    }
  } catch (err) {
    // Regla 3: Fallback silencioso ante errores de API o JSON corrupto
    console.warn(`[cite-rag] Fallback activo en Gate 2: ${err.message}. Empleando ranking BM25 determinista.`);
    usedFallback = true;
    evaluations = candidatos.map((c, index) => ({
      chunk_id: c.id,
      relevancia: Math.max(10 - index, 5),
      responde_directamente: index === 0,
      motivo: 'Fallback determinista por error en LLM Reranker'
    }));
  }

  const evalMap = new Map();
  for (const ev of evaluations) {
    if (ev?.chunk_id) {
      evalMap.set(ev.chunk_id, {
        relevancia: Number(ev.relevancia || 0),
        responde_directamente: Boolean(ev.responde_directamente),
        motivo: ev.motivo || ''
      });
    }
  }

  const rankedCandidatos = candidatos.map(c => {
    const ev = evalMap.get(c.id) || { relevancia: 0, responde_directamente: false, motivo: 'no evaluado' };
    return {
      ...c,
      relevancia: ev.relevancia,
      responde_directamente: ev.responde_directamente,
      motivoRerank: ev.motivo
    };
  });

  rankedCandidatos.sort((a, b) => b.relevancia - a.relevancia);
  const approved = rankedCandidatos.filter(c => c.relevancia >= minRerank);

  return { approved, evaluations, usedFallback };
}
