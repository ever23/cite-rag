import test from 'node:test';
import assert from 'node:assert/strict';
import { verificarGrounding, normalizeForMatch, checkCitationMatch } from '../src/ai/grounding.js';
import { evaluateGate2Rerank } from '../src/ai/gateEvaluator.js';
import { applySectionSiblingCohesion } from '../src/core/retriever/cohesion.js';

test('03. Gate 3 Grounding: Verificación Estricta de Citas Literales', async (t) => {
  const sourceChunks = [
    {
      id: 'doc#p57-c1',
      file_name: 'doc_rector.pdf',
      page: 57,
      category: 'informatica',
      text: 'Al culminar el Trayecto II el participante obtiene el título de Técnico Superior Universitario en Informática y culminado el Trayecto IV obtiene el título de Ingeniero en Informática.'
    }
  ];

  await t.test('1. Coincidencia exacta de cita literal', () => {
    const res = verificarGrounding(
      ['Al culminar el Trayecto II el participante obtiene el título de Técnico Superior Universitario en Informática'],
      sourceChunks
    );
    assert.strictEqual(res.valido, true);
    assert.strictEqual(res.citasValidadas.length, 1);
    assert.strictEqual(res.citasValidadas[0].pagina, 57);
  });

  await t.test('2. Coincidencia con elipsis (...) en citas largas', () => {
    const res = verificarGrounding(
      ['Al culminar el Trayecto II el participante obtiene el título ... obtiene el título de Ingeniero en Informática'],
      sourceChunks
    );
    assert.strictEqual(res.valido, true);
    assert.strictEqual(res.citasValidadas.length, 1);
  });

  await t.test('3. Detección y rechazo de citas alucinadas (inventadas)', () => {
    const res = verificarGrounding(
      ['El participante obtiene el título de Doctor en Ciencias de la Computación Cuántica al finalizar el semestre'],
      sourceChunks
    );
    assert.strictEqual(res.valido, false);
    assert.strictEqual(res.citasValidadas.length, 0);
  });
});

test('04. Gate 2 Evaluator: Fallback Determinista y Modo Puro', async (t) => {
  const candidatos = [
    { id: 'c1', file_name: 'a.md', page: 1, text: 'texto 1' },
    { id: 'c2', file_name: 'a.md', page: 2, text: 'texto 2' }
  ];

  await t.test('1. Modo Puro sin IA: Aprueba con ranking BM25', async () => {
    const res = await evaluateGate2Rerank({
      query: 'texto',
      candidatos,
      llm: null,
      minRerank: 6
    });
    assert.strictEqual(res.approved.length, 2);
    assert.strictEqual(res.usedFallback, false);
    assert.strictEqual(res.approved[0].id, 'c1');
  });

  await t.test('2. Fallback determinista cuando la función LLM falla', async () => {
    const faultyLlm = async () => {
      throw new Error('API Rate limit exceeded 429');
    };
    const res = await evaluateGate2Rerank({
      query: 'texto',
      candidatos,
      llm: faultyLlm,
      minRerank: 6
    });
    assert.strictEqual(res.usedFallback, true);
    assert.strictEqual(res.approved.length, 2);
    assert.strictEqual(res.approved[0].id, 'c1');
  });
});
