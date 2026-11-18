import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { CiteRag } from '../src/index.js';

test('04. CiteRag SDK: Integración completa de Indexación, Búsqueda y Compuertas', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cite-rag-test-'));
  const testDoc1 = path.join(tempDir, 'reglamento.md');
  const testDoc2 = path.join(tempDir, 'malla.md');

  fs.writeFileSync(
    testDoc1,
    `# REGLAMENTO DE ESTUDIOS\n## Artículo 15. De los requisitos de grado\nPara obtener el título de Ingeniero en Informática es indispensable aprobar el Proyecto Sociotecnológico.`
  );

  fs.writeFileSync(
    testDoc2,
    `# MALLA CURRICULAR\n## Trayecto II\n### Unidad Curricular: Algorítmica y Programación II\nEsta unidad cuenta con 5 unidades de crédito y se dicta en régimen semestral.`
  );

  const rag = new CiteRag({ docsDir: tempDir });

  await t.test('1. index: Indexación de directorio', async () => {
    const result = await rag.index(tempDir, { category: 'informatica' });
    assert.strictEqual(result.totalDocumentos, 2);
    assert.ok(result.totalChunks >= 2);
    assert.ok(fs.existsSync(path.join(tempDir, '.cite-rag', 'index.db')));
  });

  await t.test('2. search (Modo Puro): Búsqueda sin IA con 0 tokens', async () => {
    const result = await rag.search('Proyecto Sociotecnologico');
    assert.ok(result.chunks.length > 0);
    assert.strictEqual(result.chunks[0].file_name, 'reglamento.md');
    assert.ok(result.chunks[0].text.includes('Proyecto Sociotecnológico'));
  });

  await t.test('3. consultar (Modo con IA): Pipeline con LLM simulado y Gate 3 verificado', async () => {
    const mockLlm = async (prompt, { type }) => {
      if (type === 'rerank') {
        return JSON.stringify([
          { chunk_id: 'informatica:reglamento.md#p1-c0', relevancia: 9, responde_directamente: true, motivo: 'Habla del proyecto' }
        ]);
      }
      if (type === 'generate') {
        return JSON.stringify({
          encontrado: true,
          respuesta: 'Para obtener el título de Ingeniero es indispensable aprobar el Proyecto Sociotecnológico.',
          citas: [
            {
              chunk_id: 'informatica:reglamento.md#p1-c0',
              texto_literal: 'Para obtener el título de Ingeniero en Informática es indispensable aprobar el Proyecto Sociotecnológico.'
            }
          ]
        });
      }
      return '';
    };

    rag.llm = mockLlm;
    const res = await rag.consultar({ pregunta: 'Que se requiere para obtener el titulo de Ingeniero' });
    assert.strictEqual(res.estado, 'respondido');
    assert.strictEqual(res.citas.length, 1);
    assert.ok(res.respuesta.includes('Proyecto Sociotecnológico'));
    assert.strictEqual(res.fuentes[0].documento, 'reglamento.md');
  });

  rag.close();
  // Verificar que close() sea idempotente
  rag.close();

  await t.test('4. Coexistencia en SQLite de archivos con igual fileName en distintas categorías y withEngine', async () => {
    const dirNormativa = path.join(tempDir, 'normativa');
    const dirEjemplos = path.join(tempDir, 'ejemplos');
    fs.mkdirSync(dirNormativa, { recursive: true });
    fs.mkdirSync(dirEjemplos, { recursive: true });

    fs.writeFileSync(
      path.join(dirNormativa, 'manual.md'),
      '# MANUAL NORMATIVA\nLas normas de evaluación establecen la asistencia obligatoria del 75%.'
    );
    fs.writeFileSync(
      path.join(dirEjemplos, 'manual.md'),
      '# MANUAL EJEMPLOS\nEjemplo práctico de evaluación continua con proyectos semanales.'
    );

    await CiteRag.withEngine({ docsDir: tempDir }, async (engine) => {
      await engine.index(path.join(dirNormativa, 'manual.md'), { category: 'normativa' });
      await engine.index(path.join(dirEjemplos, 'manual.md'), { category: 'ejemplos' });

      const resNormativa = await engine.search('asistencia obligatoria', { category: 'normativa' });
      const resEjemplos = await engine.search('proyectos semanales', { category: 'ejemplos' });

      assert.strictEqual(resNormativa.chunks[0].id, 'normativa:manual.md#p1-c0');
      assert.strictEqual(resEjemplos.chunks[0].id, 'ejemplos:manual.md#p1-c0');
      assert.ok(resNormativa.chunks[0].text.includes('asistencia obligatoria'));
      assert.ok(resEjemplos.chunks[0].text.includes('proyectos semanales'));

      // 4b. getStats y listDocuments
      const stats = engine.getStats();
      assert.ok(stats.totalChunks >= 4);
      assert.ok(stats.archivos.some(a => a.file_name === 'manual.md' && a.category === 'normativa'));
      assert.ok(stats.archivos.some(a => a.file_name === 'manual.md' && a.category === 'ejemplos'));
      assert.strictEqual(engine.listDocuments({ category: 'ejemplos' }).length, 1);

      // 4c. Reindexado con force: true limpia fragmentos previos
      fs.writeFileSync(
        path.join(dirNormativa, 'manual.md'),
        '# MANUAL NORMATIVA ACTUALIZADO\nLas nuevas normas exigen el 80% de asistencia.'
      );
      await engine.index(path.join(dirNormativa, 'manual.md'), { category: 'normativa', force: true });
      const oldQuery = await engine.search('75%', { category: 'normativa' });
      assert.strictEqual(oldQuery.chunks.length, 0);
      const newQuery = await engine.search('80%', { category: 'normativa' });
      assert.strictEqual(newQuery.chunks.length, 1);

      // 4d. consultar() en modo FTS5 puro hidrata citas
      const pureRes = await engine.consultar({
        pregunta: 'proyectos semanales',
        categoria: ['', 'ejemplos']
      });
      assert.strictEqual(pureRes.estado, 'respondido');
      assert.strictEqual(pureRes.citas.length, 1);
      assert.strictEqual(pureRes.citas[0].chunk_id, 'ejemplos:manual.md#p1-c0');
      assert.ok(pureRes.citas[0].texto_literal.includes('proyectos semanales'));

      // 4e. deleteDocument elimina solo la categoría indicada
      const deleted = engine.deleteDocument('manual.md', { category: 'normativa' });
      assert.strictEqual(deleted.documentsDeleted, 1);
      assert.strictEqual(engine.listDocuments({ category: 'normativa' }).length, 0);
      assert.strictEqual(engine.listDocuments({ category: 'ejemplos' }).length, 1);
    });
  });

  // Breve espera para que el filesystem libere los handles en Windows
  await new Promise(r => setTimeout(r, 50));
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Si Windows retiene el lock transitoriamente en temp, no fallar la suite
  }
});
