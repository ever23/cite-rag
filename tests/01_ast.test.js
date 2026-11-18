import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyHeadingLine,
  detectRepeatingHeadersFooters,
  isTableOfContentsPage,
  isTableRowLine,
  buildDocumentAST
} from '../src/core/ast/parser.js';
import { compileASTToChunks } from '../src/core/ast/chunker.js';
import { tokenize, lightSpanishStem } from '../src/core/tokenizer/spanish.js';

test('01. Tokenizer y Stemmer en Español', async (t) => {
  await t.test('1. lightSpanishStem: Normalización de plurales', () => {
    assert.strictEqual(lightSpanishStem('evaluaciones'), 'evaluacion');
    assert.strictEqual(lightSpanishStem('jueces'), 'juez');
    assert.strictEqual(lightSpanishStem('unidades'), 'unidad');
    assert.strictEqual(lightSpanishStem('profesores'), 'profesor');
    assert.strictEqual(lightSpanishStem('examenes'), 'examen');
    assert.strictEqual(lightSpanishStem('estudiantes'), 'estudiante');
  });

  await t.test('2. tokenize: Conservación de números, siglas y remoción de stopwords', () => {
    const tokens = tokenize('El estudiante del trayecto II aprobó 5 unidades curriculares en Informática.');
    assert.ok(tokens.includes('estudiante'));
    assert.ok(tokens.includes('trayecto'));
    assert.ok(tokens.includes('ii')); // Romano conservado
    assert.ok(tokens.includes('5'));  // Número conservado
    assert.ok(tokens.includes('unidad')); // Stem de unidades
    assert.ok(tokens.includes('curricular'));
    assert.ok(tokens.includes('informatica'));
    assert.ok(!tokens.includes('el')); // Stopword eliminada
    assert.ok(!tokens.includes('del'));
    assert.ok(!tokens.includes('en'));
  });
});

test('02. AST Parser: Clasificación Jerárquica y Detección de Estructura', async (t) => {
  await t.test('1. classifyHeadingLine: Niveles 1 a 4 y rechazos', () => {
    // Nivel 1: Markdown H1 y palabras clave mayores
    assert.deepStrictEqual(classifyHeadingLine('# Diseño Curricular Nacional'), {
      level: 1,
      title: 'Diseño Curricular Nacional'
    });
    assert.deepStrictEqual(classifyHeadingLine('CAPÍTULO II: DISEÑO CURRICULAR'), {
      level: 1,
      title: 'CAPÍTULO II: DISEÑO CURRICULAR'
    });

    // Nivel 2: Markdown H2 y numeración decimal X.Y
    assert.deepStrictEqual(classifyHeadingLine('## 2.2 Títulos y certificaciones'), {
      level: 2,
      title: '2.2 Títulos y certificaciones'
    });

    // Nivel 4: Artículos con inlineBody
    const art = classifyHeadingLine('ARTÍCULO 15. De los requisitos de egreso');
    assert.strictEqual(art.level, 4);
    assert.ok(art.title.startsWith('Artículo 15:'));
    assert.strictEqual(art.inlineBody, true);

    // Nivel 3: Numeración X.Y.Z y literales de sección
    const subDec = classifyHeadingLine('2.2.1 Perfil de Ingreso');
    assert.strictEqual(subDec.level, 3);
    const lit = classifyHeadingLine('d) Competencias profesionales por trayecto:');
    assert.strictEqual(lit.level, 3);
    assert.strictEqual(lit.title, 'd) Competencias profesionales por trayecto');

    // Nivel 4: Sub-literales compuestos
    const subLit = classifyHeadingLine('d.3.) Trayecto III');
    assert.strictEqual(subLit.level, 4);
    assert.strictEqual(subLit.title, 'd.3.) Trayecto III');

    // Rechazos deterministas
    assert.strictEqual(classifyHeadingLine('2.2 Títulos y certificaciones ................... 57'), null);
    assert.strictEqual(classifyHeadingLine('UNESCO (1998). Declaración Mundial sobre la Educación Superior.'), null);
    assert.strictEqual(
      classifyHeadingLine('Este es un párrafo ordinario que termina en punto y explica el funcionamiento del sistema.'),
      null
    );
  });

  await t.test('2. detectRepeatingHeadersFooters e isTableOfContentsPage', () => {
    const samplePages = [
      { num: 1, text: 'Ministerio del Poder Popular para la Educación Universitaria\nCAPÍTULO I\nContenido de página 1' },
      { num: 2, text: 'Ministerio del Poder Popular para la Educación Universitaria\n1.1 Justificación\nContenido de página 2' },
      { num: 3, text: 'Ministerio del Poder Popular para la Educación Universitaria\n1.2 Objetivos\nContenido de página 3' },
      { num: 4, text: 'Ministerio del Poder Popular para la Educación Universitaria\n1.3 Alcance\nContenido de página 4' }
    ];
    const repeating = detectRepeatingHeadersFooters(samplePages);
    assert.strictEqual(repeating.has('ministerio del poder popular para la educación universitaria'), true);

    const tocLines = [
      'ÍNDICE GENERAL',
      'Introducción .......................................... 5',
      'Capítulo I ............................................ 12',
      'Capítulo II ........................................... 43',
      'Referencias ........................................... 98'
    ];
    assert.strictEqual(isTableOfContentsPage(tocLines), true);
    assert.strictEqual(isTableOfContentsPage(['CAPÍTULO I', 'Este es un párrafo normal de contenido académico.']), false);
  });

  await t.test('3. isTableRowLine: Tablas con pipes y columnas', () => {
    assert.strictEqual(isTableRowLine('| Trayecto I | Matemática I | 5 UC |'), true);
    assert.strictEqual(isTableRowLine('MAT101   Matemática I   5   12'), true);
    assert.strictEqual(isTableRowLine('Trayecto Inicial    Matemática    5 UC'), true);
    assert.strictEqual(isTableRowLine('Una oración normal sin columnas tabulares.'), false);
  });
});

test('03. AST Chunker: Fusión inter-página y Herencia de Tablas', async (t) => {
  await t.test('1. Fusión inter-página y omisión de TOC', () => {
    const pdfPages = [
      {
        num: 2,
        text: `ÍNDICE\nCapítulo I .................... 10\nCapítulo II ................... 40\nCapítulo III .................. 80\nAnexos ........................ 95`
      },
      {
        num: 64,
        text: `CAPÍTULO II\n2.2 Títulos y certificaciones\nd) Competencias profesionales por trayecto:\nd.3.) Trayecto III\n• Desarrollar aplicaciones informáticas basadas en ingeniería de software.`
      },
      {
        num: 65,
        text: `• Diseñar bases de datos.\n• Instalar, configurar y manejar sistemas operativos.`
      }
    ];
    const pdfAst = buildDocumentAST(pdfPages);
    const pdfChunks = compileASTToChunks(pdfAst, { fileName: 'doc_rector.pdf', category: 'informatica' });

    assert.strictEqual(pdfChunks.length, 1);
    assert.strictEqual(
      pdfChunks[0].section,
      'CAPÍTULO II > 2.2 Títulos y certificaciones > d) Competencias profesionales por trayecto > d.3.) Trayecto III'
    );
    assert.ok(pdfChunks[0].text.includes('Desarrollar aplicaciones informáticas'));
    assert.ok(pdfChunks[0].text.includes('Diseñar bases de datos'));
  });

  await t.test('2. Repetición automática de cabecera de tabla en fragmento de continuación', () => {
    const rows = [];
    for (let i = 1; i <= 20; i++) {
      rows.push(`| UC-${i} | Unidad Curricular de Prueba Número ${i} del Programa | ${i} UC |`);
    }
    const tableMarkdown = `# MALLA CURRICULAR\nTabla oficial de unidades curriculares:\n| Código | Nombre de Unidad | Créditos |\n| --- | --- | --- |\n${rows.join('\n')}`;
    const tableAst = buildDocumentAST([{ num: 10, text: tableMarkdown }]);
    const tableChunks = compileASTToChunks(tableAst, {
      fileName: 'malla.md',
      category: 'informatica',
      targetChunkSize: 450
    });

    assert.ok(tableChunks.length >= 2);
    // El segundo chunk debe heredar la fila cabecera
    assert.ok(tableChunks[1].text.includes('| Código | Nombre de Unidad | Créditos |'));
  });

  await t.test('3. Prefijo de categoría en chunkId evita colisiones entre categorías distintas', () => {
    const astA = buildDocumentAST([{ num: 1, text: '# Manual\nContenido de normativa vigente.' }]);
    const astB = buildDocumentAST([{ num: 1, text: '# Manual\nContenido de ejemplos prácticos.' }]);

    const chunksNormativa = compileASTToChunks(astA, { fileName: 'manual.pdf', category: 'Normativa' });
    const chunksEjemplos = compileASTToChunks(astB, { fileName: 'manual.pdf', category: 'ejemplos' });
    const chunksDefault = compileASTToChunks(astA, { fileName: 'manual.pdf' });

    assert.strictEqual(chunksNormativa[0].id, 'normativa:manual.pdf#p1-c0');
    assert.strictEqual(chunksEjemplos[0].id, 'ejemplos:manual.pdf#p1-c0');
    assert.strictEqual(chunksDefault[0].id, 'general:manual.pdf#p1-c0');
    assert.notStrictEqual(chunksNormativa[0].id, chunksEjemplos[0].id);
  });
});
