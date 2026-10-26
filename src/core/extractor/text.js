import fs from 'fs';

/**
 * Extrae texto de un archivo Markdown (.md) o texto plano (.txt).
 * @param {string} filePath
 * @returns {Promise<Array<{ num: number, text: string }>>}
 */
export async function extractText(filePath) {
  const content = await fs.promises.readFile(filePath, 'utf-8');
  return [{ num: 1, text: content }];
}
