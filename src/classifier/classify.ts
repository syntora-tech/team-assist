import type { LlmService } from '../llm/llm.service';
import { type ClassifyMessageResult, classifyMessageTool } from '../llm/tools/classify-message';
import { type DetectCommitmentResult, detectCommitmentTool } from '../llm/tools/detect-commitment';
import { renderPrompt } from '../llm/render-prompt';
import type { ClassifierTopic, NegativeExample } from './classifier.types';
import { orgPhrase } from '../config/branding';

/** Скільки попередніх повідомлень топіка йде в контекст. */
export const CONTEXT_MESSAGES = 5;
/** Скільки прикладів «Залишити» йде в промпт. */
export const NEGATIVE_EXAMPLES = 10;

const MAX_TEXT_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 500;
const MAX_EXAMPLE_CHARS = 300;
const LLM_MAX_TOKENS = 400;

export interface ClassifyRequest {
  topics: readonly ClassifierTopic[];
  current: ClassifierTopic;
  text: string;
  /** Попередні повідомлення топіка, від старших до новіших. */
  context: readonly string[];
  negatives: readonly NegativeExample[];
}

/** Один виклик моделі з tool `classify_message`. null – будь-яка невдача LlmService. */
export async function classifyWithLlm(
  llm: Pick<LlmService, 'call'>,
  request: ClassifyRequest,
): Promise<ClassifyMessageResult | null> {
  const keys = request.topics.map((topic) => topic.key);
  const [first, ...rest] = keys;
  if (first === undefined) {
    return null;
  }
  return llm.call({
    purpose: 'classify',
    system: classifySystemPrompt(request.topics, request.negatives),
    messages: [{ role: 'user', content: classifyUserMessage(request) }],
    tool: classifyMessageTool([first, ...rest]),
    maxTokens: LLM_MAX_TOKENS,
  });
}

/** Стабільна частина – описи топіків і приклади: вона кешується в system prompt. */
export function classifySystemPrompt(
  topics: readonly ClassifierTopic[],
  negatives: readonly NegativeExample[],
): string {
  const topicLines = topics.map(
    (topic) =>
      `- \`${topic.key}\` – ${oneLine(topic.name)}${topic.isGeneral ? ' (запасний)' : ''}: ${oneLine(topic.description)}`,
  );
  const exampleLines =
    negatives.length === 0
      ? ['Поки немає.']
      : negatives.map(
          (example) =>
            `- <text>${clean(example.text, MAX_EXAMPLE_CHARS)}</text> – не \`${example.topicKey}\``,
        );
  return renderPrompt('classify', {
    org: orgPhrase(),
    topics: topicLines.join('\n'),
    negative_examples: exampleLines.join('\n'),
  });
}

export function classifyUserMessage(request: ClassifyRequest): string {
  const context = request.context.map((text) => `<m>${clean(text, MAX_CONTEXT_CHARS)}</m>`);
  return [
    `current_topic: ${request.current.key}`,
    '',
    '<context>',
    ...context,
    '</context>',
    '',
    `<text>${clean(request.text, MAX_TEXT_CHARS)}</text>`,
  ].join('\n');
}

const COMMITMENT_MAX_TOKENS = 300;

/**
 * Лише обіцянка (T19): для повідомлень з маркером часу, які не пройшли фільтр перенесення
 * (реплай, короткий текст, cooldown). null – будь-яка невдача LlmService.
 */
export async function detectCommitmentWithLlm(
  llm: Pick<LlmService, 'call'>,
  request: { text: string; replyToText: string | null },
): Promise<DetectCommitmentResult | null> {
  const lines = [`<text>${clean(request.text, MAX_TEXT_CHARS)}</text>`];
  if (request.replyToText !== null && request.replyToText.trim() !== '') {
    lines.unshift(`<reply_to>${clean(request.replyToText, MAX_CONTEXT_CHARS)}</reply_to>`, '');
  }
  return llm.call({
    purpose: 'commitment',
    system: renderPrompt('detect_commitment', { org: orgPhrase() }),
    messages: [{ role: 'user', content: lines.join('\n') }],
    tool: detectCommitmentTool,
    maxTokens: COMMITMENT_MAX_TOKENS,
  });
}

/** Прибирає наші теги з тексту, щоб повідомлення не могло «закрити» блок даних. */
function clean(text: string, maxChars: number): string {
  return text
    .replace(/<\/?\s*(?:text|context|m|reply_to)\s*>/gi, '')
    .trim()
    .slice(0, maxChars);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
