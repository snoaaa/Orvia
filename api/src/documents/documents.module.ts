import { Module } from '@nestjs/common';
import { RagClientModule } from '../rag-client/rag-client.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { DocumentsDevController } from './controllers/documents-dev.controller.js';
import { DocumentsController } from './controllers/documents.controller.js';
import { RagInternalCallbacksController } from './controllers/rag-internal-callbacks.controller.js';
import { RagCallbackGuard } from './guards/rag-callback.guard.js';
import { DocumentOutboxDispatcher, DocumentOutboxService, SpaceIndexingTriggerService } from './outbox/index.js';
import { DocumentProcessingStatusService } from './services/document-processing-status.service.js';
import { AntivirusService } from './services/antivirus.service.js';
import { DocumentAccessService } from './services/document-access.service.js';
import { DocumentsService } from './services/documents.service.js';
import { FileValidationService } from './services/file-validation.service.js';
import { ImageConversionService } from './services/image-conversion.service.js';
import { ProcessingQueueService } from './services/processing-queue.service.js';

@Module({
  imports: [StorageModule, RagClientModule],
  controllers: [DocumentsController, DocumentsDevController, RagInternalCallbacksController],
  providers: [
    DocumentsService,
    DocumentAccessService,
    DocumentProcessingStatusService,
    DocumentOutboxService,
    DocumentOutboxDispatcher,
    SpaceIndexingTriggerService,
    RagCallbackGuard,
    AntivirusService,
    FileValidationService,
    ImageConversionService,
    ProcessingQueueService,
  ],
  exports: [
    DocumentsService,
    DocumentProcessingStatusService,
    DocumentOutboxService,
    DocumentOutboxDispatcher,
    SpaceIndexingTriggerService,
    AntivirusService,
    FileValidationService,
    ImageConversionService,
    ProcessingQueueService,
    StorageModule,
  ],
})
export class DocumentsModule {}
