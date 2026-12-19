import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PublicModule } from '../public/public.module';
import { ConsentController } from './consent.controller';
import { ConsentService } from './consent.service';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';

@Module({
  imports: [AuthModule, PublicModule],
  controllers: [ConsentController],
  providers: [ConsentService, LeagueRateLimitGuard],
})
export class ConsentModule {}
