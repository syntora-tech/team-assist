import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const PROMPTS_DIR = resolve(process.cwd(), 'prompts');

const NAME = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export class PromptRenderError extends Error {
  override name = 'PromptRenderError';
}

/**
 * Читає `prompts/<name>.md` і підставляє `{{var}}`.
 * Плейсхолдер без значення – помилка, щоб у модель не пішов недописаний промпт.
 */
export function renderPrompt(
  name: string,
  vars: Record<string, string | number> = {},
  dir: string = PROMPTS_DIR,
): string {
  if (!NAME.test(name)) {
    throw new PromptRenderError(`Недопустима назва промпту: ${name}`);
  }
  const template = readFileSync(resolve(dir, `${name}.md`), 'utf8');
  return template.replace(PLACEHOLDER, (_match, key: string) => {
    const value = vars[key];
    if (value === undefined) {
      throw new PromptRenderError(`Промпт ${name}: немає значення для {{${key}}}`);
    }
    return String(value);
  });
}
