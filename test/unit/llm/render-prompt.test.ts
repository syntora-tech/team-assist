import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { PromptRenderError, renderPrompt } from '../../../src/llm/render-prompt';

describe('renderPrompt', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'prompts-'));
    writeFileSync(
      join(dir, 'classify.md'),
      'Топіки:\n{{topics}}\nПоріг {{ threshold }}, ще раз {{topics}}',
    );
    mkdirSync(join(dir, 'draft'));
    writeFileSync(join(dir, 'draft', 'email.md'), 'Лист для {{name}}');
  });

  it('підставляє змінні, зокрема з пробілами й повторно', () => {
    expect(renderPrompt('classify', { topics: 'sales', threshold: 0.75 }, dir)).toBe(
      'Топіки:\nsales\nПоріг 0.75, ще раз sales',
    );
  });

  it('читає вкладені шаблони prompts/draft/*.md', () => {
    expect(renderPrompt('draft/email', { name: 'NOVAX' }, dir)).toBe('Лист для NOVAX');
  });

  it('не підставляє плейсхолдери зі значень повторно', () => {
    expect(renderPrompt('draft/email', { name: '{{name}}' }, dir)).toBe('Лист для {{name}}');
  });

  it('падає, якщо змінної немає', () => {
    expect(() => renderPrompt('classify', { topics: 'sales' }, dir)).toThrow(PromptRenderError);
    expect(() => renderPrompt('classify', { topics: 'sales' }, dir)).toThrow(/threshold/);
  });

  it('не виходить за межі каталогу prompts', () => {
    expect(() => renderPrompt('../secret', {}, dir)).toThrow(PromptRenderError);
    expect(() => renderPrompt('/etc/passwd', {}, dir)).toThrow(PromptRenderError);
  });
});
