import {
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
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
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { auditContextFromRequest } from '../../audit/utils/audit-request-context.util.js';
import { CurrentUser } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { UploadedFile as IUploadedFile } from '../../documents/interfaces/index.js';
import { pipeAvatarStream } from '../../storage/utils/avatar-stream.util.js';
import { UpdateMyProfileDto } from '../dto/index.js';
import { AvatarUpdateResultEntity, UserProfileEntity } from '../entities/index.js';
import { ProfileService } from '../services/profile.service.js';

const MULTIPART_AVATAR_CAP_BYTES = 10 * 1024 * 1024;

/**
 * Self-service user profile endpoints (§4.5, #393).
 *
 * Accessible to any active authenticated user (Platform Admin, School Admin, and Staff with
 * document-management rights) without requiring admin `users:*` permissions.
 */
@ApiTags('Profile')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Account suspended or not activated' })
@Controller('profile')
export class ProfileController {
  constructor(private readonly profileService: ProfileService) {}

  @Get()
  @ApiOperation({
    summary: 'Get the signed-in user profile and role-specific context (#393)',
    description:
      'Returns account metadata, roles, permissions, schools, groups, active sessions, and a summary tailored to ' +
      'Platform Admin, School Admin, or Staff with document-management rights.',
  })
  @ApiResponse({ status: 200, description: 'Signed-in user profile', type: UserProfileEntity })
  async getMyProfile(@CurrentUser() actor: AuthenticatedUser): Promise<UserProfileEntity> {
    return this.profileService.getMyProfile(actor);
  }

  @Patch()
  @ApiOperation({
    summary: 'Update the signed-in user display name (#393)',
    description: 'Updates fullName for the signed-in user and records a user_updated audit event.',
  })
  @ApiResponse({ status: 200, description: 'Updated profile', type: UserProfileEntity })
  @ApiResponse({ status: 400, description: 'Invalid payload' })
  async updateMyProfile(
    @Body() dto: UpdateMyProfileDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserProfileEntity> {
    return this.profileService.updateMyProfile(actor, dto, auditContextFromRequest(req));
  }

  @Get('avatar')
  @ApiOperation({
    summary: 'Stream the signed-in user profile picture from folder storage (#393)',
  })
  @ApiResponse({ status: 200, description: 'Profile picture image binary stream' })
  @ApiResponse({ status: 404, description: 'No profile picture set' })
  async getMyAvatar(
    @CurrentUser() actor: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.profileService.getMyAvatarStream(actor);
    pipeAvatarStream(res, payload);
  }

  @Post('avatar')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MULTIPART_AVATAR_CAP_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload or replace the signed-in user profile picture (#393)',
    description:
      'Stores the validated image file inside the configured storage folder (avatars/{userId}/{uuid}.{ext}) ' +
      'and persists only the relative storage key in the database.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Profile picture image (JPEG, PNG, WebP, or HEIC, max 5 MB)',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Profile picture saved', type: AvatarUpdateResultEntity })
  @ApiResponse({ status: 400, description: 'Missing file, unsupported image format, or infected payload' })
  @ApiResponse({ status: 413, description: 'Image exceeds 5 MB maximum size' })
  async uploadMyAvatar(
    @UploadedFile() file: IUploadedFile,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<AvatarUpdateResultEntity> {
    return this.profileService.uploadMyAvatar(actor, file, auditContextFromRequest(req));
  }

  @Delete('avatar')
  @ApiOperation({
    summary: 'Remove the signed-in user profile picture (#393)',
  })
  @ApiResponse({ status: 200, description: 'Profile picture removed', type: AvatarUpdateResultEntity })
  async deleteMyAvatar(
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<AvatarUpdateResultEntity> {
    return this.profileService.deleteMyAvatar(actor, auditContextFromRequest(req));
  }
}
