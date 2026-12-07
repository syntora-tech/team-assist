import { describe, expect, it } from 'vitest';

import { toClassifierMessage } from '../../../src/classifier/classifier-message';
import { groupMessage } from '../../helpers/fake-telegram';

const CHAT = -1009876543210;

describe('toClassifierMessage', () => {
  it('повідомлення в топіку: службовий reply на корінь топіка – не відповідь', () => {
    const result = toClassifierMessage(
      groupMessage({ chatId: CHAT, threadId: 2, text: 'лід від агенції', messageId: 900 }),
      false,
    );
    expect(result).toMatchObject({
      chatId: CHAT,
      threadId: 2,
      messageIds: [900],
      authorIsBot: false,
      isReply: false,
      isCommand: false,
      isService: false,
      text: 'лід від агенції',
    });
  });

  it('справжня відповідь, команда, бот, редагування, медіа з підписом', () => {
    const reply = groupMessage({
      chatId: CHAT,
      extra: {
        reply_to_message: groupMessage({
          chatId: CHAT,
          messageId: 5,
          text: 'коли оцінка?',
          from: { id: 42, is_bot: false, first_name: 'Марта' },
        }) as never,
      },
    });
    // T19: автор і текст повідомлення, на яке відповіли, – для синків і пошуку обіцянки.
    expect(toClassifierMessage(reply, false)).toMatchObject({
      isReply: true,
      replyToAuthorId: 42,
      replyToText: 'коли оцінка?',
    });

    // Реплай на службове створення топіка – не реплай.
    const inTopic = toClassifierMessage(groupMessage({ chatId: CHAT, threadId: 2 }), false);
    expect(inTopic).toMatchObject({ isReply: false, replyToAuthorId: null, replyToText: null });

    const command = groupMessage({
      chatId: CHAT,
      text: '/remind завтра',
      extra: { entities: [{ type: 'bot_command', offset: 0, length: 7 }] },
    });
    expect(toClassifierMessage(command, false).isCommand).toBe(true);

    const fromBot = groupMessage({
      chatId: CHAT,
      from: { id: 1, is_bot: true, first_name: 'GroupAnonymousBot' },
    });
    expect(toClassifierMessage(fromBot, false).authorIsBot).toBe(true);

    expect(toClassifierMessage(groupMessage({ chatId: CHAT }), true).isEdit).toBe(true);

    const photo = groupMessage({
      chatId: CHAT,
      text: null,
      extra: {
        photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }],
        caption: 'КП',
        media_group_id: 'g1',
      },
    });
    expect(toClassifierMessage(photo, false)).toMatchObject({
      text: 'КП',
      hasMedia: true,
      mediaGroupId: 'g1',
      isService: false,
    });
  });

  it('службове повідомлення без тексту й медіа', () => {
    const pinned = groupMessage({ chatId: CHAT, text: null });
    expect(toClassifierMessage(pinned, false).isService).toBe(true);
  });
});
