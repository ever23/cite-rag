/**
 * Definiciones de tipos para cite-rag.
 * Provee autocompletado e IntelliSense completo para TypeScript y editores modernos.
 */

export interface Chunk {
  id: string;
  document_id: string;
  file_name: string;
  category?: string;
  section: string;
  page: number;
  header?: string;
  text: string;
  score?: number;
  relevancia?: number;
  responde_directamente?: boolean;
}

export interface SearchOptions {
  k?: number;
  category?: string | string[];
  fileName?: string;
  minScore?: number;
}

export interface SearchResult {
  chunks: Chunk[];
  totalMatches: number;
  query: string;
}

export interface RerankEvaluation {
  chunk_id: string;
  relevancia: number;
  responde_directamente: boolean;
  motivo?: string;
}

export interface GroundingCheckResult {
  valido: boolean;
  citasValidadas: Array<{
    chunk_id: string;
    texto_literal: string;
    fileName?: string;
    categoria?: string;
    pagina?: number;
  }>;
}

export interface LLMAdapter {
  generarRespuesta(params: {
    pregunta: string;
    topChunks: Chunk[];
    modelId?: string;
  }): Promise<{
    encontrado: boolean;
    respuesta: string;
    citas: Array<{ chunk_id?: string; texto_literal: string } | string>;
    error?: string;
  }>;

  rerankFragmentos?(params: {
    pregunta: string;
    candidatos: Chunk[];
    modelId?: string;
  }): Promise<RerankEvaluation[]>;
}

export interface CiteRagOptions {
  /** Ruta al archivo SQLite local (por defecto: '.cite-rag/index.db') */
  storage?: string;
  /** Adaptador LLM opcional para el pipeline aumentado con IA (Gate 1 -> Gate 2 -> Gate 3) */
  llm?: LLMAdapter;
  /** Número máximo de fragmentos a recuperar en modo búsqueda (por defecto: 16) */
  topK?: number;
  /** Umbral léxico mínimo para Gate 1 (por defecto: 0.5) */
  minBm25?: number;
  /** Umbral mínimo de relevancia semántica para Gate 2 (por defecto: 6) */
  minRerank?: number;
  /** Número máximo de fragmentos finales que recibe el LLM (por defecto: 5) */
  maxFinalChunks?: number;
  /** Mensaje retornado cuando no se encuentra evidencia en los documentos */
  mensajeAbstencion?: string;
}

export interface ConsultarOptions {
  pregunta: string;
  carrera?: string | string[];
  categoria?: string | string[];
  nombre_documento?: string;
}

export interface ConsultarResult {
  estado: 'respondido' | 'abstencion';
  motivo?: string;
  respuesta: string;
  fuentes: Array<{
    documento: string;
    categoria: string;
    pagina: number;
  }>;
  citas: Array<{
    chunk_id: string;
    texto_literal: string;
    fileName?: string;
    categoria?: string;
    pagina?: number;
  }>;
  metricas: {
    candidatosCount: number;
    maxBm25: number;
    maxRerank: number;
    llamadasLLM: number;
  };
}

export interface IndexOptions {
  category?: string;
  force?: boolean;
}

export interface IndexResult {
  totalDocumentos: number;
  totalChunks: number;
  archivos: Array<{
    fileName: string;
    category: string;
    chunksCount: number;
  }>;
}

export class CiteRag {
  constructor(options?: CiteRagOptions);

  /**
   * Indexa un archivo o directorio completo en la base de datos SQLite en disco.
   */
  index(targetPath: string, options?: IndexOptions): Promise<IndexResult>;

  /**
   * Modo Puro: Búsqueda léxica ultrarrápida con Section Sibling Cohesion (0 llamadas a IA).
   */
  search(query: string, options?: SearchOptions): Promise<SearchResult>;

  /**
   * Modo Aumentado: Pipeline completo con 3 compuertas (Gate 1 -> Gate 2 -> Gate 3).
   * Requiere haber configurado la opción `llm` en el constructor.
   */
  consultar(options: ConsultarOptions): Promise<ConsultarResult>;

  /**
   * Cierra las conexiones activas a la base de datos SQLite.
   */
  close(): void;
}

export default CiteRag;
