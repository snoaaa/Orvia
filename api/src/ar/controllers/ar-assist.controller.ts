import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { auditContextFromRequest } from '../../audit/utils/audit-request-context.util.js';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { UploadedFile as MulterFile } from '../../documents/interfaces/index.js';
import { pipeAvatarStream } from '../../storage/utils/avatar-stream.util.js';
import { AR_IMAGE_MAX_BYTES } from '../constants/ar.constants.js';
import {
  ArSearchDto,
  CreateArInterventionDto,
  ListAssistFichesQueryDto,
  ListAssistInterventionsQueryDto,
  RecognizeArQueryDto,
  UpdateArInterventionDto,
} from '../dto/ar.dto.js';
import {
  ArEvidenceEntity,
  ArFicheEntity,
  ArInterventionEntity,
  ArRecognitionEntity,
  PaginatedArInterventionsEntity,
} from '../entities/ar.entities.js';
import { ArFichesService } from '../services/ar-fiches.service.js';
import { ArInterventionsService } from '../services/ar-interventions.service.js';
import { ArRecognitionService } from '../services/ar-recognition.service.js';

@ApiTags('AR (assistance)')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing ar:use permission or suspended account' })
@Controller('ar/assist')
export class ArAssistController {
  constructor(
    private readonly fiches: ArFichesService,
    private readonly interventions: ArInterventionsService,
    private readonly recognition: ArRecognitionService,
  ) {}

  @Get('fiches')
  @RequirePermission('ar:use')
  @ApiOperation({
    summary: 'Published AR fiches of the spaces you may read, for the AR mode (optionally one space)',
  })
  @ApiResponse({ status: 200, type: [ArFicheEntity] })
  async listFiches(
    @Query() query: ListAssistFichesQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArFicheEntity[]> {
    return this.fiches.listAssist(actor, query);
  }

  @Get('fiches/by-marker/:code')
  @RequirePermission('ar:use')
  @ApiParam({ name: 'code', description: 'Marker code scanned from a QR code (`orvia://ar/<code>` or raw code)' })
  @ApiOperation({ summary: 'Resolve a scanned QR / marker code to its published fiche' })
  @ApiResponse({ status: 200, type: ArFicheEntity })
  @ApiResponse({ status: 400, description: 'Invalid marker code' })
  @ApiResponse({ status: 404, description: 'Fiche not found or not accessible' })
  async getFicheByMarker(
    @Param('code') code: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArFicheEntity> {
    return this.fiches.getAssistByMarker(actor, code);
  }

  @Get('fiches/:id')
  @RequirePermission('ar:use')
  @ApiParam({ name: 'id', description: 'AR fiche UUID' })
  @ApiOperation({ summary: 'Get a published accessible fiche with its steps, markers and evidence hints' })
  @ApiResponse({ status: 200, type: ArFicheEntity })
  @ApiResponse({ status: 404, description: 'Fiche not found or not accessible' })
  async getFiche(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArFicheEntity> {
    return this.fiches.getAssist(actor, id);
  }

  @Get('fiches/:id/reference-image')
  @RequirePermission('ar:use')
  @ApiOperation({ summary: 'Stream the reference image of a published accessible fiche' })
  @ApiResponse({ status: 200, description: 'Image binary stream' })
  async getReferenceImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    pipeAvatarStream(res, await this.fiches.openAssistReferenceImage(actor, id));
  }

  @Post('fiches/:id/search')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ar:use')
  @ApiOperation({
    summary: 'RAG passages of the fiche space matching a free AR request ("Voir la preuve", spec §8.1 step 4)',
  })
  @ApiResponse({ status: 200, type: ArEvidenceEntity })
  async search(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ArSearchDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArEvidenceEntity> {
    return this.fiches.search(actor, id, dto);
  }

  @Post('fiches/:id/steps/:stepId/evidence')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ar:use')
  @ApiOperation({
    summary: 'RAG passages supporting one step ("Voir la preuve"): the step evidence query or its title/instruction',
  })
  @ApiResponse({ status: 200, type: ArEvidenceEntity })
  @ApiResponse({ status: 404, description: 'Fiche or step not found' })
  async stepEvidence(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('stepId', new ParseUUIDPipe()) stepId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArEvidenceEntity> {
    return this.fiches.stepEvidence(actor, id, stepId);
  }

  @Post('recognize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ar:use')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: AR_IMAGE_MAX_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Markerless recognition of a camera frame against the published fiches the user may see (vision model)',
    description:
      'Returns `matched: true` with the best candidate fiche, or `matched: false` with a reason ' +
      '(`not_configured` when AR_VISION_API_KEY is absent, `no_match`, `recognition_failed`, `no_fiches`).',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 200, type: ArRecognitionEntity })
  async recognize(
    @UploadedFile() file: MulterFile,
    @Query() query: RecognizeArQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArRecognitionEntity> {
    return this.recognition.recognize(actor, file, query.spaceId);
  }

  @Post('interventions')
  @RequirePermission('ar:use')
  @ApiOperation({ summary: 'Start an AR intervention on a published accessible fiche' })
  @ApiResponse({ status: 201, type: ArInterventionEntity })
  async createIntervention(
    @Body() dto: CreateArInterventionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArInterventionEntity> {
    return this.interventions.create(actor, dto, auditContextFromRequest(req));
  }

  @Get('interventions')
  @RequirePermission('ar:use')
  @ApiOperation({ summary: 'Device history: your own AR interventions, newest first' })
  @ApiResponse({ status: 200, type: PaginatedArInterventionsEntity })
  async listInterventions(
    @Query() query: ListAssistInterventionsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedArInterventionsEntity> {
    return this.interventions.listOwn(actor, query);
  }

  @Get('interventions/:id')
  @RequirePermission('ar:use')
  @ApiParam({ name: 'id', description: 'Intervention UUID' })
  @ApiOperation({ summary: 'One of your AR interventions with its confirmed steps and photo annotations' })
  @ApiResponse({ status: 200, type: ArInterventionEntity })
  @ApiResponse({ status: 404, description: 'Intervention not found' })
  async getIntervention(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArInterventionEntity> {
    return this.interventions.getOwn(actor, id);
  }

  @Patch('interventions/:id')
  @RequirePermission('ar:use')
  @ApiParam({ name: 'id', description: 'Intervention UUID' })
  @ApiOperation({ summary: 'Confirm steps, add a note and/or complete or abort the intervention' })
  @ApiResponse({ status: 200, type: ArInterventionEntity })
  async updateIntervention(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateArInterventionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArInterventionEntity> {
    return this.interventions.updateOwn(actor, id, dto, auditContextFromRequest(req));
  }

  @Post('interventions/:id/photo')
  @RequirePermission('ar:use')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: AR_IMAGE_MAX_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Attach an annotated photo to your intervention',
    description:
      'Upload the captured image under `file`, plus an optional `annotations` text field: a JSON array ' +
      '[{ "x": 0..1, "y": 0..1, "label": "Step 1" }] describing the overlay drawn on the photo.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        annotations: { type: 'string', description: 'JSON array of { x, y, label }' },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, type: ArInterventionEntity })
  async uploadPhoto(
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFile() file: MulterFile,
    @Body('annotations') annotations: unknown,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArInterventionEntity> {
    return this.interventions.uploadPhoto(actor, id, file, annotations, auditContextFromRequest(req));
  }
}
