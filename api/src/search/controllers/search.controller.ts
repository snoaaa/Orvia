import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { ChatRateLimitGuard } from '../../conversations/guards/chat-rate-limit.guard.js';
import { SearchQueryDto } from '../dto/search-query.dto.js';
import { PaginatedSearchResultsEntity } from '../entities/search-results.entity.js';
import { SearchService } from '../services/search.service.js';

@ApiTags('Search')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission or suspended account' })
@ApiResponse({ status: 429, description: 'Too many requests in a minute; the `Retry-After` header gives the seconds to wait' })
@UseGuards(ChatRateLimitGuard)
@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @RequirePermission('documents:read')
  @ApiOperation({
    summary: 'Search the documents you may read, by words and by meaning (#281)',
    description:
      'Results are grouped by document, most relevant first, each with its best passages and the page to open. The ' +
      'scope is the one of `GET /documents`, without the documents that have no available version. The groups come from ' +
      'the 50 best passages, followed by the documents whose title or tags hold every word. A document that is not ' +
      'published to anyone is found by its title and tags only, by its managers.',
  })
  @ApiResponse({ status: 200, description: 'Paginated documents with their passages', type: PaginatedSearchResultsEntity })
  @ApiResponse({ status: 400, description: 'Invalid query parameters' })
  @ApiResponse({ status: 503, description: 'The search service is unavailable; try again later' })
  @ApiResponse({ status: 504, description: 'The search service took too long; try again later' })
  async search(
    @Query() query: SearchQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedSearchResultsEntity> {
    return this.searchService.search(actor, query);
  }
}
