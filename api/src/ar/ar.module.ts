import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { SearchModule } from '../search/search.module.js';
import { AR_RECOGNIZER } from './constants/ar.constants.js';
import { ArAdminController } from './controllers/ar-admin.controller.js';
import { ArAssistController } from './controllers/ar-assist.controller.js';
import { ArFichesService } from './services/ar-fiches.service.js';
import { ArInterventionsService } from './services/ar-interventions.service.js';
import { ArRecognitionService, VisionArRecognizer } from './services/ar-recognition.service.js';

/**
 * AR assistance (spec §8): fiches & steps (portal, `ar:manage`), the mobile AR side (`ar:use`) with QR marker
 * resolution, markerless recognition, RAG evidence retrieval and the field interventions history.
 */
@Module({
  imports: [DocumentsModule, SearchModule],
  controllers: [ArAdminController, ArAssistController],
  providers: [
    ArFichesService,
    ArInterventionsService,
    ArRecognitionService,
    { provide: AR_RECOGNIZER, useClass: VisionArRecognizer },
  ],
  exports: [ArFichesService, ArInterventionsService],
})
export class ArModule {}
