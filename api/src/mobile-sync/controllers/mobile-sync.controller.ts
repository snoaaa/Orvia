import { Body, Controller, Get, Header, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  CreateOfflineSelectionDto,
  ListChangesQueryDto,
  RegisterDeviceDto,
  SubmitPendingQuestionDto,
  SyncChangesDto,
} from '../dto/index.js';
import {
  DeviceEntity,
  OfflineSelectionEntity,
  PendingQuestionEntity,
  SyncPageEntity,
} from '../entities/index.js';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { ChatRateLimitGuard, CountsAsQuestion } from '../../conversations/guards/chat-rate-limit.guard.js';
import { MobileSyncService } from '../services/mobile-sync.service.js';
import { SyncFeedService } from '../services/sync-feed.service.js';

@ApiTags('Mobile & Synchronization')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission or suspended account' })
@Controller('mobile-sync')
export class MobileSyncController {
  constructor(
    private readonly mobileSyncService: MobileSyncService,
    private readonly syncFeedService: SyncFeedService,
  ) {}

  @Post('devices')
  @RequirePermission('devices:register')
  @ApiOperation({ summary: 'Register a mobile device for sync' })
  @ApiResponse({ status: 201, description: 'Device registered', type: DeviceEntity })
  async registerDevice(@Body() dto: RegisterDeviceDto): Promise<DeviceEntity> {
    return this.mobileSyncService.registerDevice(dto);
  }

  @Get('devices/user/:userId')
  @RequirePermission('devices:manage')
  @ApiOperation({ summary: 'List registered devices for a user' })
  @ApiParam({ name: 'userId', description: 'User UUID' })
  @ApiResponse({ status: 200, description: 'Devices list', type: [DeviceEntity] })
  async listDevices(@Param('userId') userId: string): Promise<DeviceEntity[]> {
    return this.mobileSyncService.listDevices(userId);
  }

  @Post('offline-selections')
  @RequirePermission('offline:select')
  @ApiOperation({ summary: 'Register documents/spaces selected for offline caching' })
  @ApiResponse({ status: 201, description: 'Offline selection registered', type: OfflineSelectionEntity })
  async createOfflineSelection(@Body() dto: CreateOfflineSelectionDto): Promise<OfflineSelectionEntity> {
    return this.mobileSyncService.createOfflineSelection(dto);
  }

  @Post('pending-questions')
  @RequirePermission('messages:send')
  @UseGuards(ChatRateLimitGuard)
  @CountsAsQuestion()
  @ApiOperation({ summary: 'Queue an offline question submitted from mobile client' })
  @ApiResponse({ status: 201, description: 'Question queued for resolution', type: PendingQuestionEntity })
  @ApiResponse({ status: 400, description: 'Empty, too long or binary question, or any other field' })
  @ApiResponse({ status: 429, description: 'Too many questions in a minute; the `Retry-After` header gives the seconds to wait' })
  async submitPendingQuestion(@Body() dto: SubmitPendingQuestionDto): Promise<PendingQuestionEntity> {
    return this.mobileSyncService.queuePendingQuestion(dto);
  }

  // No @RequirePermission (#285): someone who lost `sync:execute` must still be told to remove their data.
  @Get('changes')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'What changed for you since your last sync, page by page (#284, #285)',
    description:
      'Your roles and permissions, spaces, documents with their versions, conversations, messages with their ' +
      'references, and saved answers, with the same access rules as their own routes. What you may no longer see is ' +
      'sent as a `delete`. Without `sync:execute` you only get your roles and permissions. Call it without a cursor the first time, then with the ' +
      '`nextCursor` of the last page saved on the device, until `hasMore` is false. After a cut, send the last saved ' +
      'cursor again: the sync continues where it stopped.',
  })
  @ApiResponse({ status: 200, description: 'A page of changes', type: SyncPageEntity })
  @ApiResponse({ status: 400, description: 'Invalid cursor or limit' })
  async listChanges(
    @Query() query: ListChangesQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SyncPageEntity> {
    return this.syncFeedService.listChanges(actor, query);
  }

  @Post('sync')
  @RequirePermission('sync:execute')
  @ApiOperation({ summary: 'Synchronize mobile offline changes with backend' })
  @ApiResponse({ status: 200, description: 'Sync processed successfully' })
  async syncChanges(@Body() dto: SyncChangesDto) {
    return this.mobileSyncService.processSync(dto);
  }
}
