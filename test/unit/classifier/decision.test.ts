import { describe, expect, it } from 'vitest';

import { decide } from '../../../src/classifier/decision';
import { GENERAL, PEOPLE, SALES, TOPICS } from './fixtures';

const THRESHOLD = 0.75;

describe('decide – таблиця рішень', () => {
  it('модель вказала поточний топік → нічого', () => {
    expect(decide({ topic_key: 'sales', confidence: 0.99 }, SALES, TOPICS, THRESHOLD)).toEqual({
      action: 'none',
      why: 'current_topic',
    });
  });

  it('модель вказала General з іншого топіка → нічого: General не ціль', () => {
    expect(decide({ topic_key: 'general', confidence: 0.99 }, SALES, TOPICS, THRESHOLD)).toEqual({
      action: 'none',
      why: 'general',
    });
  });

  it('інший топік, confidence ≥ порогу → pending (межа включно)', () => {
    expect(decide({ topic_key: 'sales', confidence: 0.75 }, GENERAL, TOPICS, THRESHOLD)).toEqual({
      action: 'pending',
      topic: SALES,
    });
    expect(decide({ topic_key: 'people', confidence: 0.9 }, SALES, TOPICS, THRESHOLD)).toEqual({
      action: 'pending',
      topic: PEOPLE,
    });
  });

  it('інший топік, confidence < порогу → skipped', () => {
    expect(decide({ topic_key: 'sales', confidence: 0.74 }, GENERAL, TOPICS, THRESHOLD)).toEqual({
      action: 'skipped',
      topic: SALES,
    });
  });

  it('ключ, якого немає в цьому чаті → нічого', () => {
    expect(
      decide({ topic_key: 'marketing', confidence: 0.95 }, GENERAL, TOPICS, THRESHOLD),
    ).toEqual({ action: 'none', why: 'unknown_topic' });
  });
});
