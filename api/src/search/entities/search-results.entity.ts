import { ApiProperty } from '@nestjs/swagger';
import { CitationZoneEntity } from '../../conversations/entities/message-citation.entity.js';

/** A passage found in a document (#281). `versionId`, `pageOrImageId` and `zone` open it like a chat citation. */
export class SearchPassageEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Version the passage was read in' })
  versionId: string;

  @ApiProperty({ example: 14, minimum: 1, description: 'Page to open (1 for an image)' })
  pageNumber: number;

  @ApiProperty({ example: 'page-14', description: 'Page or image identifier inside the version' })
  pageOrImageId: string;

  @ApiProperty({ example: 'Lost cards', nullable: true, type: String, description: 'Heading the passage is under' })
  sectionTitle: string | null;

  @ApiProperty({ example: 'A lost card is renewed at the front desk within two days.', description: 'Text of the passage' })
  excerpt: string;

  @ApiProperty({ type: () => CitationZoneEntity, nullable: true, description: 'Where the passage is on the page' })
  zone: CitationZoneEntity | null;

  constructor(partial: SearchPassageEntity) {
    Object.assign(this, partial);
  }
}

/** A document of the results, with its best passages first (#281). */
export class SearchResultEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'Document UUID' })
  documentId: string;

  @ApiProperty({ example: 'Student handbook', description: 'Document title' })
  title: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Space UUID' })
  spaceId: string;

  @ApiProperty({ example: 'School life', description: 'Space name' })
  spaceName: string;

  @ApiProperty({ example: 'École Centrale', description: 'School name' })
  schoolName: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Version to open' })
  versionId: string;

  @ApiProperty({ example: 'application/pdf', description: 'MIME type of that version' })
  mimeType: string;

  @ApiProperty({ example: '2026-10-17T12:00:00.000Z', description: 'When the document was added' })
  createdAt: Date;

  @ApiProperty({ example: 3, description: 'Passages found in the document; `passages` holds the best five' })
  passageCount: number;

  @ApiProperty({
    type: () => [SearchPassageEntity],
    description: 'Best passages, most relevant first. Empty when only the title or the tags match',
  })
  passages: SearchPassageEntity[];

  constructor(partial: SearchResultEntity) {
    Object.assign(this, partial);
  }
}

export class PaginatedSearchResultsEntity {
  @ApiProperty({ type: () => [SearchResultEntity], description: 'Documents of this page, most relevant first' })
  data: SearchResultEntity[];

  @ApiProperty({ example: 12, description: 'Documents found' })
  total: number;

  @ApiProperty({ example: 1, description: 'Current page number' })
  page: number;

  @ApiProperty({ example: 10, description: 'Documents per page' })
  limit: number;

  @ApiProperty({ example: 2, description: 'Total number of pages' })
  totalPages: number;

  constructor(partial: PaginatedSearchResultsEntity) {
    Object.assign(this, partial);
  }
}
