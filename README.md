# cite-rag

> **Motor RAG local estructurado por AST con cohesión de secciones, persistencia en disco con SQLite FTS5 y verificación matemática de citas.**  
> Diseñado para operar en la **terminal (CLI)**, como **servidor MCP** para agentes de código (Cursor, Claude Code, Antigravity, Windsurf) o como **librería/SDK** importable en proyectos Node.js y TypeScript.

---

## 🎯 Por qué cite-rag

Los motores RAG tradicionales (LangChain, LlamaIndex, Chroma) sufren de tres fallas críticas en producción:
1. **Consumo desmedido de RAM:** Cargan arrays gigantes de embeddings en la memoria de JavaScript o requieren servidores pesados (Ollama, PyTorch, 2-4 GB de RAM).
2. **El "Síndrome de la Página Huérfana":** Usan chunking plano por caracteres. Si una tabla, reglamento o materia abarca 3 páginas, las páginas 2 y 3 no repiten el nombre de la materia, el reranker las descarta y el modelo trunca la respuesta.
3. **Alucinaciones por falta de Grounding:** Confían ciegamente en la respuesta del LLM sin comprobar si las citas textuales existen en el documento original.

**`cite-rag` resuelve esto mediante una arquitectura dual:**
- **Nivel 1 (Modo Puro / 100% Offline / Cero Tokens):** Opera como un motor de búsqueda estructural ultrarrápido sobre SQLite FTS5 en disco (RAM $< 30\text{ MB}$, latencia $< 2\text{ ms}$). Emplea AST para heredar títulos/cabeceras y **Section Sibling Cohesion** para recuperar secuencias continuas de páginas o tablas.
- **Nivel 2 (Modo Aumentado con IA opcional):** Activa un pipeline de 3 compuertas deterministas (Gate 1: Léxico $\to$ Gate 2: Rerank semántico con fallback $\to$ Gate 3: Verificación matemática de citas textuales en código JavaScript).
- **Prompts optimizados en inglés:** Las instrucciones internas y prompts del sistema se procesan en inglés para ahorrar entre 30% y 50% de tokens frente a prompts en español, respondiendo fielmente en el idioma de la consulta.

---

## 📦 Instalación

```bash
# Como dependencia en tu proyecto Node.js
npm install cite-rag

# O para usarlo directamente en la terminal sin instalar nada
npx cite-rag --help
```

---

## 🚀 Uso en Terminal (CLI)

### 1. Indexar documentos
Indexa archivos `.pdf` (digitales o escaneados), `.docx`, `.md` y `.txt`. La base de datos SQLite se crea automáticamente dentro de la misma carpeta (`.cite-rag/index.db`):

```bash
npx cite-rag index ./documentos
```

### 2. Búsqueda estructurada (Modo Puro, 0 tokens)
Recupera fragmentos con contexto jerárquico, número de página y cohesión de secciones:

```bash
# Salida formateada con colores
npx cite-rag search ./documentos "plan de estudios ingenieria"

# Salida en JSON puro (ideal para scripts o agentes CLI)
npx cite-rag search ./documentos "requisitos de grado" --json
```

### 3. Consulta con Síntesis y Citas Verificadas (Modo con IA)
Detecta automáticamente tu `GEMINI_API_KEY` u `OPENAI_API_KEY` en el entorno:

```bash
npx cite-rag ask ./documentos "cuales son las unidades de programacion II"
```

### 4. Servidor MCP (Model Context Protocol) para Cursor, Claude Code y Antigravity
Inicia un servidor MCP estándar por `stdio` exponiendo las herramientas `search_documents` y `ask_documents`:

```bash
npx cite-rag serve ./documentos
```

Configuración en `claude_desktop_config.json` o settings de tu agente:
```json
{
  "mcpServers": {
    "cite-rag": {
      "command": "npx",
      "args": ["cite-rag", "serve", "/ruta/a/tus/documentos"]
    }
  }
}
```

---

## 💻 Uso como Librería / SDK (Node.js & TypeScript)

`cite-rag` está desarrollado en **JavaScript nativo (ES Modules)** y cuenta con un archivo [`src/index.d.ts`](./src/index.d.ts) para ofrecer autocompletado e IntelliSense completo en TypeScript y editores modernos sin necesidad de compilar.

### Ejemplo 1: Modo Puro (Sin IA / 0 Tokens / Ultra-rápido)

```javascript
import { CiteRag } from 'cite-rag';

const rag = new CiteRag({ docsDir: './mis-documentos' });

// 1. Indexar carpeta
await rag.index('./mis-documentos');

// 2. Búsqueda estructurada con Section Sibling Cohesion
const { chunks } = await rag.search('requisitos de aprobacion');

for (const chunk of chunks) {
  console.log(`Documento: ${chunk.file_name} (Pág. ${chunk.page})`);
  console.log(`Sección: ${chunk.section}`);
  console.log(chunk.text);
}

rag.close();
```

---

### Ejemplo 2: Modo Aumentado con IA (Rerank + Grounding Gate 3)

Puedes pasarle **cualquier proveedor de LLM** (Gemini, OpenAI, Claude, Ollama) mediante una **función simple única**:

```javascript
import { CiteRag } from 'cite-rag';

const rag = new CiteRag({
  docsDir: './mis-documentos',
  // Una sola función atiende Rerank, Generación y OCR
  llm: async (prompt, { type, systemPrompt }) => {
    const respuesta = await miServicioIA.completar({ prompt, systemPrompt });
    return respuesta.texto;
  }
});

const resultado = await rag.consultar({
  pregunta: '¿Cuáles son las materias del trayecto II?'
});

if (resultado.estado === 'respondido') {
  console.log('Respuesta verificada:\n', resultado.respuesta);
  console.log('Fuentes:', resultado.fuentes);
  console.log('Citas literales comprobadas:', resultado.citas);
} else {
  console.log('Abstención determinista:', resultado.motivo);
}

rag.close();
```

---

## 🛡️ Las 3 Compuertas Deterministas (Gates)

```
[Consulta del Usuario]
          ↓
[1. Búsqueda Léxica SQLite FTS5 (BM25)]
          ↓
[Gate 1] ¿El puntaje supera el umbral mínimo?
  ├── NO  ──>  🛑 Abstención Determinista (0 Tokens gastados)
  └── SÍ  ──>  [Gate 2] Rerank Semántico Ligero (LLM) con fallback a BM25
                     ↓
               [Universal Section Sibling Cohesion]
               (Carga correlativa de todas las páginas continuas)
                     ↓
               [Generador LLM con Contrato de Citas]
                     ↓
               [Gate 3] ¿Las citas existen literalmente en el texto? (Código JS)
                 ├── SÍ  ──>  ✅ Respuesta Oficial con Fuentes
                 └── NO  ──>  🛑 Abstención: Posible alucinación abortada
```

---

## 🔍 Subsistema de OCR para PDFs Escaneados

Si un documento PDF es escaneado (imágenes sin capa vectorial de texto):
1. **Revisa la tabla `ocr_cache` en SQLite:** Si ya fue digitalizado previamente, carga las páginas al instante ($0\text{ ms}$, 0 tokens).
2. **Revisa archivos `.ocr.json` existentes:** Si proviene de un sistema con OCR previo (como `Notas`), importa la transcripción automáticamente.
3. **Procesamiento en Lotes de 5 Páginas:** Si se dispone de adaptador LLM, procesa en ventanas de 5 páginas para evitar desbordar límites de tokens, parsea los delimitadores `=== PÁGINA X ===` y guarda el progreso incremental en SQLite.

---

## ⚙️ Opciones de Configuración

| Parámetro | Tipo | Por defecto | Descripción |
|---|---|---|---|
| `docsDir` | `string` | `undefined` | Directorio base de documentos (ubica la BD en `<docsDir>/.cite-rag/index.db`). |
| `storage` | `string` | `.cite-rag/index.db` | Ruta personalizada al archivo de base de datos SQLite. |
| `llm` | `Function \| Object` | `null` | Función o conector para habilitar Rerank, Generación y OCR. |
| `topK` | `number` | `16` | Número máximo de candidatos recuperados en búsqueda. |
| `minBm25` | `number` | `0.000001` | Umbral léxico mínimo para Gate 1. |
| `minRerank` | `number` | `6` | Nota mínima (0-10) en Gate 2 para aprobar un fragmento. |
| `maxFinalChunks`| `number` | `5` | Número de fragmentos enviados al generador de síntesis. |
| `mensajeAbstencion`| `string` | (Estándar) | Mensaje devuelto cuando no se halla información verificable. |

---

## 🧪 Pruebas Automatizadas

El proyecto cuenta con un suite completo de pruebas unitarias e integradas ejecutables de forma nativa sin dependencias externas:

```bash
npm test
```

---

## 🔒 Licencia

Propietaria y privada. Todos los derechos reservados © [Enyerber Franco](https://github.com/enyerberfranco). Prohibida su distribución o uso no autorizado.
