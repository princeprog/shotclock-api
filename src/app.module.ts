import { RosterImportController } from './league/roster-import.controller';
import { ReportsController } from './league/reports.controller';
import { ConsentModule } from './league/consent.module';
import { ConsentController } from './league/consent.controller';
import { PrivacyModule } from './privacy/privacy.module';
import { PrivacyController } from './privacy/privacy.controller';
import { StaffController } from './league/staff.controller';
import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AdminModule } from './admin/admin.module';
import { AdminGatewayGuard } from './admin/admin-gateway.guard';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module';
import { LeagueModule } from './league/league.module';
import { AuthController } from './auth/auth.controller';
import { LiveController } from './league/live.controller';
import { ScorekeepersController } from './league/scorekeepers.controller';
import { LeagueController } from './league/league.controller';
import { PublicModule } from './public/public.module';
import { PublicController } from './public/public.controller';
import { RequestScopeMiddleware } from './common/request-scope';
import { MonitoringModule } from './monitoring/monitoring.module';
import { SupportModule } from './support/support.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env.local', '.env'] }),
    AuthModule,
    AdminModule,
    LeagueModule,
    ConsentModule,
    PrivacyModule,
    PublicModule,
    MonitoringModule,
    SupportModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: AdminGatewayGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) { consumer.apply(RequestScopeMiddleware).forRoutes(AppController, AuthController, RosterImportController, ReportsController, LeagueController, LiveController, ScorekeepersController, StaffController, ConsentController, PrivacyController, PublicController); }
}
