import {
  Body,
  Controller,
  Delete,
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
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermission,
} from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { UploadedFile as MulterFile } from '../../documents/interfaces/index.js';
import { pipeAvatarStream } from '../../storage/utils/avatar-stream.util.js';
import { AR_IMAGE_MAX_BYTES } from '../constants/ar.constants.js';
import {
  CreateArFicheDto,
  ListAdminInterventionsQueryDto,
  ListArFichesQueryDto,
  UpdateArFicheDto,
} from '../dto/ar.dto.js';
import {
  ArFicheEntity,
  ArInterventionEntity,
  PaginatedArFichesEntity,
  PaginatedArInterventionsEntity,
} from '../entities/ar.entities.js';
import { ArFichesService } from '../services/ar-fiches.service.js';
import { ArInterventionsService } from '../services/ar-interventions.service.js';

@ApiTags('AR (management)')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission, out of school scope or suspended account' })
@Controller('ar')
export class ArAdminController {
  constructor(
    private readonly fiches: ArFichesService,
    private readonly interventions: ArInterventionsService,
  ) {}

  @Get('fiches')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'List AR fiches of the schools you manage (ar:manage)' })
  @ApiResponse({ status: 200, type: PaginatedArFichesEntity })
  async listFiches(
    @Query() query: ListArFichesQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedArFichesEntity> {
    return this.fiches.listAdmin(actor, query);
  }

  @Post('fiches')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'Create an AR fiche with its ordered steps' })
  @ApiResponse({ status: 201, type: ArFicheEntity })
  async createFiche(
    @Body() dto: CreateArFicheDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArFicheEntity> {
    return this.fiches.createAdmin(actor, dto, auditContextFromRequest(req));
  }

  @Get('fiches/:id')
  @RequirePermission('ar:manage')
  @ApiParam({ name: 'id', description: 'AR fiche UUID' })
  @ApiOperation({ summary: 'Get an AR fiche with its steps' })
  @ApiResponse({ status: 200, type: ArFicheEntity })
  @ApiResponse({ status: 404, description: 'Fiche not found' })
  async getFiche(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArFicheEntity> {
    return this.fiches.getAdmin(actor, id);
  }

  @Patch('fiches/:id')
  @RequirePermission('ar:manage')
  @ApiParam({ name: 'id', description: 'AR fiche UUID' })
  @ApiOperation({ summary: 'Update an AR fiche; when `steps` is present the whole step list is replaced' })
  @ApiResponse({ status: 200, type: ArFicheEntity })
  async updateFiche(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateArFicheDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArFicheEntity> {
    return this.fiches.updateAdmin(actor, id, dto, auditContextFromRequest(req));
  }

  @Delete('fiches/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('ar:manage')
  @ApiParam({ name: 'id', description: 'AR fiche UUID' })
  @ApiOperation({ summary: 'Soft-delete an AR fiche (hidden from the mobile AR mode)' })
  @ApiResponse({ status: 204, description: 'Fiche deleted' })
  async deleteFiche(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.fiches.deleteAdmin(actor, id, auditContextFromRequest(req));
  }

  @Post('fiches/:id/reference-image')
  @RequirePermission('ar:manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: AR_IMAGE_MAX_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload the reference image of a fiche (image target for AR recognition)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, type: ArFicheEntity })
  async uploadReferenceImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFile() file: MulterFile,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArFicheEntity> {
    return this.fiches.uploadReferenceImage(actor, id, file, auditContextFromRequest(req));
  }

  @Delete('fiches/:id/reference-image')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'Remove the reference image of a fiche' })
  @ApiResponse({ status: 200, type: ArFicheEntity })
  async deleteReferenceImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<ArFicheEntity> {
    return this.fiches.deleteReferenceImage(actor, id, auditContextFromRequest(req));
  }

  @Get('fiches/:id/reference-image')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'Stream the reference image of a fiche' })
  @ApiResponse({ status: 200, description: 'Image binary stream' })
  async getReferenceImage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    pipeAvatarStream(res, await this.fiches.openAdminReferenceImage(actor, id));
  }

  @Get('interventions')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'List field interventions of the schools you manage (ar:manage)' })
  @ApiResponse({ status: 200, type: PaginatedArInterventionsEntity })
  async listInterventions(
    @Query() query: ListAdminInterventionsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedArInterventionsEntity> {
    return this.interventions.listAdmin(actor, query);
  }

  @Get('interventions/:id')
  @RequirePermission('ar:manage')
  @ApiOperation({ summary: 'Get one field intervention with its confirmed steps, note and photo annotations' })
  @ApiResponse({ status: 200, type: ArInterventionEntity })
  async getIntervention(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ArInterventionEntity> {
    return this.interventions.getAdmin(actor, id);
  }

  @Get('interventions/:id/photo')
  @RequireAnyPermission('ar:use', 'ar:manage')
  @ApiOperation({ summary: 'Stream the annotated photo of an intervention (owner with ar:use, or ar:manage in scope)' })
  @ApiResponse({ status: 200, description: 'Image binary stream' })
  async getInterventionPhoto(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    pipeAvatarStream(res, await this.interventions.openPhoto(actor, id));
  }
}
