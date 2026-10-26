#!/usr/bin/env node

import path from 'path';
import fs from 'fs';
import { CiteRag } from '../src/index.js';
import { startMcpServer } from '../src/mcp/server.js';

const args = process.argv.slice(2);

function printHelp() {
  console.log(`
\x1b[1m\x1b[36mcite-rag\x1b[0m - Motor RAG local estructurado por AST con cohesión de secciones y verificación de citas.

\x1b[1mUSO:\x1b[0m
  cite-rag index <ruta_documentos> [opciones]
  cite-rag search <ruta_documentos> "<consulta>" [opciones]
  cite-rag ask <ruta_documentos> "<pregunta>" [opciones]
  cite-rag serve <ruta_documentos> [opciones]

\x1b[1mCOMANDOS:\x1b[0m
  \x1b[32mindex\x1b[0m <ruta>             Indexa archivos (.pdf, .docx, .md, .txt) en SQLite FTS5 en disco.
  \x1b[32msearch\x1b[0m <ruta> "<query>"   Búsqueda pura sin IA con cohesión de secciones (0 tokens, ultrarrápido).
  \x1b[32mask\x1b[0m <ruta> "<pregunta>"   Consulta con síntesis IA y verificación estricta de citas (Gate 3).
  \x1b[32mserve\x1b[0m <ruta>             Inicia el servidor MCP (Model Context Protocol) por stdio para agentes.

\x1b[1mOPCIONES:\x1b[0m
  --k <número>              Número de fragmentos a recuperar (por defecto: 8)
  --cat <categoría>         Filtrar por categoría (ej. informatica, general)
  --storage <ruta_db>       Ruta personalizada a la base de datos SQLite (por defecto: <ruta>/.cite-rag/index.db)
  --force                   Forzar reindexación de archivos sin usar caché
  --json                    Salida en formato JSON puro por stdout (ideal para scripts y agentes)
  -h, --help                Muestra esta ayuda

\x1b[1mEJEMPLOS:\x1b[0m
  cite-rag index ./docs
  cite-rag search ./docs "requisitos de grado" --k 5
  cite-rag search ./docs "plan de estudios" --json
  cite-rag ask ./docs "cuantas unidades tiene algoritmica"
  cite-rag serve ./docs
  `.trim());
}

function parseFlags(rawArgs) {
  const flags = {
    k: 8,
    cat: null,
    storage: null,
    force: false,
    json: false
  };
  const positionals = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--force') {
      flags.force = true;
    } else if (arg === '--k' && i + 1 < rawArgs.length) {
      flags.k = Number(rawArgs[++i]);
    } else if (arg === '--cat' && i + 1 < rawArgs.length) {
      flags.cat = rawArgs[++i];
    } else if (arg === '--storage' && i + 1 < rawArgs.length) {
      flags.storage = rawArgs[++i];
    } else if (!arg.startsWith('--')) {
      positionals.push(arg);
    }
  }

  return { flags, positionals };
}

/**
 * Crea un adaptador LLM automático utilizando la API key en variables de entorno (si existe)
 * sin requerir dependencias de SDKs pesados.
 */
function createEnvLlmAdapter() {
  const geminiKey = process.env.GEMINI_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;

  if (geminiKey) {
    return async (prompt, { systemPrompt }) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`;
      const payload = {
        contents: [{ role: 'user', parts: [{ text: `${systemPrompt ? systemPrompt + '\n\n' : ''}${prompt}` }] }],
        generationConfig: { responseMimeType: 'application/json' }
      };
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!resp.ok) {
        throw new Error(`Error en API de Gemini HTTP ${resp.status}: ${await resp.text()}`);
      }
      const data = await resp.json();
      return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    };
  }

  if (openaiKey) {
    return async (prompt, { systemPrompt }) => {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openaiKey}`
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            { role: 'user', content: prompt }
          ],
          response_format: { type: 'json_object' }
        })
      });
      if (!resp.ok) {
        throw new Error(`Error en API de OpenAI HTTP ${resp.status}: ${await resp.text()}`);
      }
      const data = await resp.json();
      return data.choices?.[0]?.message?.content || '';
    };
  }

  return null;
}

async function main() {
  const { flags, positionals } = parseFlags(args);

  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const command = positionals[0];
  const targetPath = positionals[1] || '.';

  if (command === 'serve') {
    startMcpServer({ docsDir: targetPath, storage: flags.storage });
    return;
  }

  const rag = new CiteRag({
    docsDir: targetPath,
    storage: flags.storage,
    topK: flags.k,
    llm: createEnvLlmAdapter()
  });

  try {
    if (command === 'index') {
      const start = Date.now();
      if (!flags.json) {
        console.log(`\x1b[36m[cite-rag]\x1b[0m 🔨 Indexando documentos en '\x1b[1m${targetPath}\x1b[0m'...`);
      }

      const res = await rag.index(targetPath, {
        category: flags.cat || 'general',
        force: flags.force
      });

      const elapsed = ((Date.now() - start) / 1000).toFixed(2);

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\x1b[32m[cite-rag] ✅ Indexación completada en ${elapsed}s.\x1b[0m`);
        console.log(`  • Documentos procesados: ${res.totalDocumentos}`);
        console.log(`  • Chunks generados en SQLite FTS5: ${res.totalChunks}`);
        for (const f of res.archivos) {
          const status = f.cached ? '\x1b[90m(en caché)\x1b[0m' : '\x1b[32m(nuevo)\x1b[0m';
          console.log(`    - ${f.fileName} [${f.chunksCount} chunks] ${status}`);
        }
      }
      return;
    }

    if (command === 'search') {
      const query = positionals[2];
      if (!query) {
        console.error('Error: Debes especificar una consulta. Ej: cite-rag search ./docs "mi busqueda"');
        process.exit(1);
      }

      const res = await rag.search(query, {
        k: flags.k,
        category: flags.cat
      });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      console.log(`\x1b[36m[cite-rag]\x1b[0m 🔍 Encontrados \x1b[1m${res.chunks.length}\x1b[0m fragmentos para "\x1b[1m${query}\x1b[0m":\n`);
      for (let i = 0; i < res.chunks.length; i++) {
        const c = res.chunks[i];
        console.log(`\x1b[33m--- [${i + 1}] ${c.file_name} (Pág. ${c.page}) ---\x1b[0m`);
        if (c.section) {
          console.log(`\x1b[90mSección: ${c.section}\x1b[0m`);
        }
        console.log(c.text);
        console.log('');
      }
      return;
    }

    if (command === 'ask') {
      const pregunta = positionals[2];
      if (!pregunta) {
        console.error('Error: Debes especificar una pregunta. Ej: cite-rag ask ./docs "mi pregunta"');
        process.exit(1);
      }

      const res = await rag.consultar({
        pregunta,
        categoria: flags.cat
      });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      if (res.estado === 'abstencion') {
        console.log(`\x1b[31m[cite-rag] 🛑 Abstención determinista:\x1b[0m ${res.respuesta}`);
        if (res.motivo) console.log(`\x1b[90mMotivo: ${res.motivo}\x1b[0m`);
        return;
      }

      console.log(`\x1b[32m[cite-rag] ✅ Respuesta verificada:\x1b[0m\n`);
      console.log(res.respuesta);
      console.log('\n\x1b[1mFuentes consultadas:\x1b[0m');
      for (const f of res.fuentes) {
        console.log(`  • ${f.documento} (Pág. ${f.pagina})`);
      }

      if (res.citas && res.citas.length > 0) {
        console.log('\n\x1b[1mCitas textuales verificadas (Gate 3):\x1b[0m');
        for (const c of res.citas) {
          console.log(`  > "${c.texto_literal}" \x1b[90m[${c.fileName} p.${c.pagina}]\x1b[0m`);
        }
      }
      return;
    }

    console.error(`Comando desconocido: '${command}'. Usa 'cite-rag --help' para ver las opciones.`);
    process.exit(1);
  } finally {
    rag.close();
  }
}

main().catch(err => {
  console.error(`\x1b[31m[cite-rag] Error:\x1b[0m ${err.message}`);
  process.exit(1);
});
