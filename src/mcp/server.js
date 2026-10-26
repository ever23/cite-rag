import readline from 'readline';
import { CiteRag } from '../index.js';

/**
 * Servidor MCP (Model Context Protocol) ligero sobre stdio.
 * Compatible con Cursor, Claude Code, Windsurf y Antigravity.
 *
 * @param {Object} options
 * @param {string} [options.docsDir]
 * @param {string} [options.storage]
 */
export function startMcpServer(options = {}) {
  const rag = new CiteRag(options);

  const tools = [
    {
      name: 'search_documents',
      description: 'Búsqueda léxica estructurada por AST con cohesión de secciones sobre los documentos locales (Modo Puro, 0 tokens). Devuelve fragmentos continuos con página y contexto jerárquico.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Términos de búsqueda o consulta' },
          k: { type: 'number', description: 'Número de fragmentos a recuperar (por defecto: 8)' },
          category: { type: 'string', description: 'Categoría o carrera a filtrar (opcional)' }
        },
        required: ['query']
      }
    },
    {
      name: 'ask_documents',
      description: 'Consulta los documentos oficiales con síntesis y verificación estricta de citas textuales (Gate 3). Erradica alucinaciones.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Pregunta específica a responder' },
          category: { type: 'string', description: 'Categoría o carrera a filtrar (opcional)' }
        },
        required: ['query']
      }
    }
  ];

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  const sendResponse = (id, result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };

  const sendError = (id, code, message) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
  };

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      const { id, method, params } = msg;

      if (method === 'initialize') {
        sendResponse(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'cite-rag', version: '0.1.0' }
        });
        return;
      }

      if (method === 'notifications/initialized') {
        return; // Sin respuesta para notificaciones
      }

      if (method === 'tools/list') {
        sendResponse(id, { tools });
        return;
      }

      if (method === 'tools/call') {
        const { name, arguments: args } = params || {};

        if (name === 'search_documents') {
          const res = await rag.search(args?.query, {
            k: args?.k || 8,
            category: args?.category || null
          });
          sendResponse(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify(res.chunks, null, 2)
              }
            ]
          });
          return;
        }

        if (name === 'ask_documents') {
          const res = await rag.consultar({
            pregunta: args?.query,
            categoria: args?.category || null
          });
          sendResponse(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify(res, null, 2)
              }
            ]
          });
          return;
        }

        sendError(id, -32601, `Herramienta desconocida: '${name}'`);
        return;
      }

      sendError(id, -32601, `Método desconocido: '${method}'`);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
    }
  });

  process.on('SIGINT', () => {
    rag.close();
    process.exit(0);
  });
}
