import { Global, Module } from '@nestjs/common';

import { TopicsModule } from '../config/topics.module';
import { ChatMembersService } from './chat-members.service';
import { MembershipTracker } from './membership-tracker';

// T28: хто учасник чату – адміни, вступи й виходи, getChatMember.
@Global()
@Module({
  imports: [TopicsModule],
  providers: [ChatMembersService, MembershipTracker],
  exports: [ChatMembersService, MembershipTracker],
})
export class MembersModule {}
