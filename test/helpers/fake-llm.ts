import type { LlmClient } from '../../src/llm/llm-client';

type CreateParams = Parameters<LlmClient['createMessage']>[0];
type ApiMessage = Awaited<ReturnType<LlmClient['createMessage']>>;

/**
 * Підміна клієнта Claude API для тестів застосунку. Відповідає tool_use із чергою
 * заготовлених input; порожня черга – помилка, тож LlmService поверне null.
 */
export class FakeLlm {
  readonly requests: CreateParams[] = [];
  private readonly answers: unknown[] = [];

  readonly client: LlmClient = {
    createMessage: (params) => {
      this.requests.push(params);
      if (this.answers.length === 0) {
        return Promise.reject(new Error('FakeLlm: немає заготовленої відповіді'));
      }
      const input = this.answers.shift();
      const toolName = params.tool_choice?.type === 'tool' ? params.tool_choice.name : 'tool';
      return Promise.resolve(toolUseMessage(params.model, toolName, input));
    },
  };

  /** Наступна відповідь – tool_use з цим input. */
  answer(input: unknown): this {
    this.answers.push(input);
    return this;
  }
}

function toolUseMessage(model: string, name: string, input: unknown): ApiMessage {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'tool_use', id: 'toolu_fake', name, input }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  } as ApiMessage;
}
