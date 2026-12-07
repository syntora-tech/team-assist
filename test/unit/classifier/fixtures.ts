import type { ClassifierMessage, ClassifierTopic } from '../../../src/classifier/classifier.types';

export const CHAT_ID = -1009876543210;
export const AUTHOR_ID = 7001;
export const LEAD_TEXT =
  'Написали з агенції Northbound, хочуть двох сеньйорів на React, рейт до 45 $/год';

export const TOPICS: ClassifierTopic[] = [
  {
    id: 1,
    key: 'general',
    name: 'General',
    description: 'Загальні розмови',
    threadId: null,
    isGeneral: true,
    llmExcluded: false,
  },
  {
    id: 2,
    key: 'sales',
    name: 'Продажі',
    description: 'Ліди, клієнти, рейти',
    threadId: 2,
    isGeneral: false,
    llmExcluded: false,
  },
  {
    id: 3,
    key: 'people',
    name: 'Люди й договори',
    description: 'Найм, договори',
    threadId: 3,
    isGeneral: false,
    llmExcluded: false,
  },
];

export const [GENERAL, SALES, PEOPLE] = TOPICS as [
  ClassifierTopic,
  ClassifierTopic,
  ClassifierTopic,
];

export function message(overrides: Partial<ClassifierMessage> = {}): ClassifierMessage {
  return {
    chatId: CHAT_ID,
    threadId: null,
    messageIds: [500],
    authorId: AUTHOR_ID,
    authorIsBot: false,
    isService: false,
    isCommand: false,
    isEdit: false,
    isReply: false,
    replyToAuthorId: null,
    replyToMessageId: null,
    replyToText: null,
    replyToBotMessageId: null,
    text: LEAD_TEXT,
    hasMedia: false,
    mediaGroupId: null,
    ...overrides,
  };
}
