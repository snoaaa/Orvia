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
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { auditContextFromRequest } from '../../audit/utils/audit-request-context.util.js';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { pipeAvatarStream } from '../../storage/utils/avatar-stream.util.js';
import { GrantDocumentManagementDto, ListUsersQueryDto, UpdateUserProfileDto } from '../dto/index.js';
import { PaginatedUsersEntity, UserDetailEntity, UserEntity } from '../entities/index.js';
import { IdentityAndAccessService } from '../services/identity-and-access.service.js';

/**
 * User management for administrators (Section 4.5): platform admins act on every school,
 * school admins on their own school only; other roles lack users:* permissions.
 */
@ApiTags('Users')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission (only platform and school admins) or another school' })
@Controller('users')
export class UsersController {
  constructor(private readonly identityService: IdentityAndAccessService) {}

  @Get()
  @RequirePermission('users:read')
  @ApiOperation({
    summary: 'Search and list users with filters and pagination',
    description:
      'Search by name or email; filter by school, role, group and status (combinable: school, role and group must ' +
      'match the same assignment). School admins only see users of their own schools and only those assignments; ' +
      'filtering on another school or its groups returns 403. Never returns password hashes or tokens.',
  })
  @ApiResponse({ status: 200, description: 'One page of users', type: PaginatedUsersEntity })
  @ApiResponse({ status: 400, description: 'Invalid query parameter or unknown role' })
  @ApiResponse({ status: 404, description: 'groupId does not exist' })
  async listUsers(
    @Query() query: ListUsersQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedUsersEntity> {
    return this.identityService.listUsers(actor, query);
  }

  @Get(':id')
  @RequirePermission('users:read')
  @ApiOperation({
    summary: "View a user's details",
    description:
      'Profile, status, assignments, groups, and active sessions with their devices. School admins only get users of ' +
      'their own schools (403 otherwise) and only those assignments and groups. Never returns password hashes or tokens.',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'The user', type: UserDetailEntity })
  @ApiResponse({ status: 400, description: 'id is not a valid UUID' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async getUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<UserDetailEntity> {
    return this.identityService.getUserDetail(id, actor);
  }

  @Get(':id/avatar')
  @RequirePermission('users:read')
  @ApiOperation({
    summary: "Stream a user's profile picture (#393)",
    description: 'Reads the image binary from the storage folder for a user in the caller’s school scope.',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'Profile picture image stream' })
  @ApiResponse({ status: 404, description: 'User or profile picture not found' })
  async getUserAvatar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.identityService.getUserAvatarStream(id, actor);
    pipeAvatarStream(res, payload);
  }

  @Patch(':id')
  @RequirePermission('users:update')
  @ApiOperation({
    summary: "Edit a user's profile (full name, email)",
    description:
      "A new email must match the allowed domains of the user's schools. School admins can only edit users of their " +
      'own schools (403 otherwise). The status cannot be changed here: use PATCH /users/{id}/suspend or /reactivate.',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'The updated user', type: UserEntity })
  @ApiResponse({ status: 400, description: 'Invalid id or body, nothing to update, or email domain not allowed' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'Email already used by another user' })
  async updateUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUserProfileDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserEntity> {
    return this.identityService.updateUserProfile(id, dto, actor, auditContextFromRequest(req));
  }

  @Post(':id/document-management')
  @RequirePermission('users:assign_role')
  @ApiOperation({
    summary: 'Grant document-management rights to a staff member (§4.5, #88)',
    description: 'Turns a staff member into a content manager for their school(s).',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'Document management rights granted', type: UserEntity })
  @ApiResponse({ status: 400, description: 'Student account or invalid payload' })
  @ApiResponse({ status: 403, description: 'Forbidden: school admin cannot grant outside their school' })
  @ApiResponse({ status: 404, description: 'User or school not found' })
  async grantDocumentManagement(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: GrantDocumentManagementDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserEntity> {
    const auditContext = auditContextFromRequest(req);
    if (dto.granted === false) {
      return this.identityService.revokeDocumentManagement(id, dto.schoolId, actor, auditContext);
    }
    return this.identityService.grantDocumentManagement(id, dto.schoolId, actor, auditContext);
  }

  @Delete(':id/document-management')
  @RequirePermission('users:assign_role')
  @ApiOperation({
    summary: 'Revoke document-management rights from a staff member (§4.5, #88)',
    description: 'Revokes document-management rights from a staff member for the specified school.',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiQuery({ name: 'schoolId', description: 'School UUID', required: true })
  @ApiResponse({ status: 200, description: 'Document management rights revoked', type: UserEntity })
  @ApiResponse({ status: 403, description: 'Forbidden: school admin cannot revoke outside their school' })
  @ApiResponse({ status: 404, description: 'User or school not found' })
  async revokeDocumentManagement(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('schoolId') schoolId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserEntity> {
    return this.identityService.revokeDocumentManagement(id, schoolId, actor, auditContextFromRequest(req));
  }

  @Patch(':id/suspend')
  @RequirePermission('users:suspend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Suspend a user and revoke all their sessions (Section 4.6)',
    description:
      'Sets the status to SUSPENDED and revokes every active session, so the user can no longer sign in, refresh, ' +
      'or use an access token already issued. Platform admins can suspend any user; school admins only users ' +
      'whose schools are all theirs, and never a user with a higher-level (platform) role. Nobody can suspend ' +
      'themselves. Idempotent: suspending an already suspended user returns 200 and revokes any session left.',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'The suspended user', type: UserEntity })
  @ApiResponse({ status: 400, description: 'id is not a valid UUID' })
  @ApiResponse({
    status: 403,
    description:
      'Missing users:suspend, own account, a user outside your schools (or in a school you do not administer), ' +
      'or a user with a higher-level role',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  async suspendUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserEntity> {
    return this.identityService.suspendUser(id, actor, auditContextFromRequest(req));
  }

  @Patch(':id/reactivate')
  @RequirePermission('users:suspend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reactivate a suspended user (Section 4.6)',
    description:
      'Lifts the suspension so the user can sign in again: the status goes back to ACTIVE, or to INVITED when the ' +
      'user was suspended before finishing the invitation (no password set and no Google account linked), so a ' +
      'setup token that is still valid works again. Sessions revoked by the suspension stay ' +
      'revoked. Same rules as suspension: platform admins act on any user; school admins only on users whose ' +
      'schools are all theirs, never on a higher-level (platform) role, and never on themselves. Idempotent for an ' +
      'ACTIVE user. A user who is currently INVITED cannot be reactivated (409).',
  })
  @ApiParam({ name: 'id', description: 'User UUID' })
  @ApiResponse({
    status: 200,
    description: 'The reactivated user: ACTIVE, or INVITED if they never finished the invitation',
    type: UserEntity,
  })
  @ApiResponse({ status: 400, description: 'id is not a valid UUID' })
  @ApiResponse({
    status: 403,
    description:
      'Missing users:suspend, own account, a user outside your schools (or in a school you do not administer), ' +
      'or a user with a higher-level role',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'The user is INVITED, not suspended' })
  async reactivateUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<UserEntity> {
    return this.identityService.reactivateUser(id, actor, auditContextFromRequest(req));
  }
}
