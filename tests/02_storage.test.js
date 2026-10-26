import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStorage } from '../src/core/storage/sqlite.js';

test('02. Storage: SQLite FTS5 en memoria', async (t) => {
  const storage = new SqliteStorage(':memory:');

  await t.test('1. saveDocument e inserción con triggers en FTS5', () => {
    storage.saveDocument({
      id: 'doc1',
      filePath: '/docs/informatica/doc_rector.pdf',
      fileName: 'doc_rector.pdf',
      category: 'informatica',
      hash: 'hash123',
      chunks: [
        {
          id: 'doc_rector.pdf#p1-c0',
          section: 'CAPÍTULO I > Objetivos',
          page: 1,
          header: 'Objetivos del PNF',
          text: 'Formar profesionales en el área de ingeniería de software y redes de computación.'
        },
        {
          id: 'doc_rector.pdf#p2-c1',
          section: 'CAPÍTULO II > Malla Curricular',
          page: 2,
          header: 'Malla Curricular',
          text: 'Unidad Curricular: Algorítmica y Programación II con 5 unidades de crédito.'
        },
        {
          id: 'doc_rector.pdf#p3-c2',
          section: 'CAPÍTULO II > Malla Curricular',
          page: 3,
          header: 'Malla Curricular',
          text: 'Unidades temáticas 7 a 12: Diseño Web, Arquitectura Cliente Servidor y Bases de Datos.'
        }
      ]
    });

    const doc = storage.getDocument('doc1');
    assert.ok(doc !== null);
    assert.strictEqual(doc.file_name, 'doc_rector.pdf');
    assert.strictEqual(doc.category, 'informatica');

    const chunks = storage.getDocumentChunks('doc1');
    assert.strictEqual(chunks.length, 3);
  });

  await t.test('2. search: Búsqueda léxica FTS5 con BM25 score', () => {
    const results = storage.search('algoritmica y programacion', { k: 5 });
    assert.ok(results.length > 0);
    assert.strictEqual(results[0].id, 'doc_rector.pdf#p2-c1');
    assert.ok(results[0].score > 0);
  });

  await t.test('3. getSectionSiblings: Recuperación de fragmentos continuos de la misma sección', () => {
    const siblings = storage.getSectionSiblings('doc1', 'CAPÍTULO II > Malla Curricular');
    assert.strictEqual(siblings.length, 2);
    assert.strictEqual(siblings[0].page, 2);
    assert.strictEqual(siblings[1].page, 3);
    assert.ok(siblings[1].text.includes('Unidades temáticas 7 a 12'));
  });

  await t.test('4. deleteDocument: Eliminación en cascada de chunks y FTS5', () => {
    storage.deleteDocument('doc1');
    assert.strictEqual(storage.getDocument('doc1'), null);
    assert.strictEqual(storage.getDocumentChunks('doc1').length, 0);

    const results = storage.search('algoritmica', { k: 5 });
    assert.strictEqual(results.length, 0);
  });

  storage.close();
});
