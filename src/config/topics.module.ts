import { Module } from '@nestjs/common';

import { TopicAllowlist } from './topic-allowlist';
import { TopicsLoader } from './topics.loader';

@Module({
  providers: [TopicsLoader, TopicAllowlist],
  exports: [TopicsLoader, TopicAllowlist],
})
export class TopicsModule {}
