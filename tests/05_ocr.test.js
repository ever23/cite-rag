import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { parseBatchIntoPages } from '../src/core/extractor/pdf.js';
import { SqliteStorage } from '../src/core/storage/sqlite.js';

test('05. OCR Subsystem: Lotes de 5 páginas y persistencia en SQLite', async (t) => {
  await t.test('1. parseBatchIntoPages: Parsea delimitadores === PÁGINA X ===', () => {
    const rawBatchResponse = `
=== PÁGINA 1 ===
REPÚBLICA BOLIVARIANA DE VENEZUELA
# REGLAMENTO GENERAL DE ESTUDIOS
Artículo 1. El presente reglamento rige para todos los estudiantes.

=== PÁGINA 2 ===
## CAPÍTULO II: DE LA EVALUACIÓN
Artículo 2. La escala de calificaciones comprende del 1 al 20.

=== PÁGINA 3 ===
[Página sin texto normativo]
    `;

    const pages = parseBatchIntoPages(rawBatchResponse, 1, 3);
    assert.strictEqual(pages.length, 2); // La página 3 sin texto normativo se descarta
    assert.strictEqual(pages[0].num, 1);
    assert.ok(pages[0].text.includes('REGLAMENTO GENERAL'));
    assert.strictEqual(pages[1].num, 2);
    assert.ok(pages[1].text.includes('CAPÍTULO II'));
  });

  await t.test('2. SqliteStorage: Persistencia incremental en ocr_cache', () => {
    const storage = new SqliteStorage(':memory:');

    // Lote 1: Páginas 1 y 2
    storage.saveOcrBatch('doc_escaneado', 'manual.pdf', [
      { num: 1, text: 'Contenido página 1' },
      { num: 2, text: 'Contenido página 2' }
    ]);

    let cached = storage.getOcrPages('doc_escaneado');
    assert.strictEqual(cached.length, 2);
    assert.strictEqual(cached[0].num, 1);
    assert.strictEqual(cached[1].num, 2);

    // Lote 2: Páginas 3 y 4 (guardado incremental sin borrar lo anterior)
    storage.saveOcrBatch('doc_escaneado', 'manual.pdf', [
      { num: 3, text: 'Contenido página 3' },
      { num: 4, text: 'Contenido página 4' }
    ]);

    cached = storage.getOcrPages('doc_escaneado');
    assert.strictEqual(cached.length, 4);
    assert.strictEqual(cached[3].num, 4);

    // Limpieza
    storage.clearOcrPages('doc_escaneado');
    assert.strictEqual(storage.getOcrPages('doc_escaneado').length, 0);

    storage.close();
  });

  await t.test('3. parseBatchIntoPages: includeEmpty=true preserva páginas vacías para trazabilidad en SQLite', () => {
    const rawBatchResponse = `
=== PÁGINA 1 ===
Artículo 1. Texto de prueba.

=== PÁGINA 2 ===
[Página sin texto normativo]
    `;

    const pages = parseBatchIntoPages(rawBatchResponse, 1, 2, { includeEmpty: true });
    assert.strictEqual(pages.length, 2);
    assert.strictEqual(pages[0].num, 1);
    assert.strictEqual(pages[0].text, 'Artículo 1. Texto de prueba.');
    assert.strictEqual(pages[1].num, 2);
    assert.strictEqual(pages[1].text, '');
  });
});
