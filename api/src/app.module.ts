import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ArModule } from './ar/ar.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { RequestIdMiddleware } from './common/observability/index.js';
import { appConfig, authConfig, chatConfig, databaseConfig, mailConfig, ragConfig, storageConfig, swaggerEnvConfig, uploadConfig } from './config/index.js';
import { ConversationsModule } from './conversations/conversations.module.js';
import { PrismaModule } from './database/prisma.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { IdentityAndAccessModule } from './identity-and-access/identity-and-access.module.js';
import { MobileSyncModule } from './mobile-sync/mobile-sync.module.js';
import { OverviewModule } from './overview/overview.module.js';
import { ProfileModule } from './profile/profile.module.js';
import { RagPerformanceModule } from './rag-performance/rag-performance.module.js';
import { SearchModule } from './search/search.module.js';
import { StorageModule } from './storage/storage.module.js';
import { SystemModule } from './system/system.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig, authConfig, chatConfig, databaseConfig, mailConfig, ragConfig, storageConfig, swaggerEnvConfig, uploadConfig],
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    StorageModule,
    AuthModule,
    IdentityAndAccessModule,
    DocumentsModule,
    ConversationsModule,
    SearchModule,
    RagPerformanceModule,
    MobileSyncModule,
    OverviewModule,
    ProfileModule,
    ArModule,
    AuditModule,
    SystemModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
