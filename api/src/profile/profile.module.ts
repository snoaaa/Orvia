import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { ProfileController } from './controllers/profile.controller.js';
import { ProfileService } from './services/profile.service.js';

@Module({
  imports: [DocumentsModule],
  controllers: [ProfileController],
  providers: [ProfileService],
  exports: [ProfileService],
})
export class ProfileModule {}
