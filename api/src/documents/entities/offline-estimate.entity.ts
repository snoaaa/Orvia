import { ApiProperty } from '@nestjs/swagger';

export class OfflineEstimateSpaceEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Space UUID' })
  spaceId: string;

  @ApiProperty({ example: 'Mathematics', description: 'Space name' })
  spaceName: string;

  @ApiProperty({ example: 12, description: 'Documents of this space the caller can read and that have an available version' })
  documentCount: number;

  @ApiProperty({ example: 18350080, description: 'Sum of the file sizes in bytes (known sizes only)' })
  totalBytes: number;

  @ApiProperty({ example: 0, description: 'Documents whose size could not be measured; above 0 the total is a lower bound' })
  unknownSizeCount: number;

  @ApiProperty({ example: 10, description: 'Documents that are PDF or images: the formats the mobile app opens and keeps offline' })
  viewableCount: number;

  @ApiProperty({ example: 17301504, description: 'Sum of the sizes of those PDF and image files in bytes (known sizes only)' })
  viewableBytes: number;

  @ApiProperty({ example: 0, description: 'PDF and image documents whose size could not be measured' })
  viewableUnknownSizeCount: number;
}

export class OfflineEstimateDocumentEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'Document UUID' })
  documentId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Space UUID' })
  spaceId: string;

  @ApiProperty({ example: 'Mathematics', description: 'Space name' })
  spaceName: string;

  @ApiProperty({ example: 'Algebra handbook', description: 'Document title' })
  title: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Latest available version UUID, the one to download' })
  versionId: string;

  @ApiProperty({ example: 2, description: 'Version number' })
  versionNo: number;

  @ApiProperty({ example: 'application/pdf', description: 'MIME type of the file' })
  mimeType: string;

  @ApiProperty({ example: 1048576, nullable: true, type: Number, description: 'File size in bytes, null when it could not be measured' })
  sizeBytes: number | null;
}

export class OfflineEstimateEntity {
  @ApiProperty({ type: [OfflineEstimateSpaceEntity], description: 'Totals per space, sorted by name' })
  spaces: OfflineEstimateSpaceEntity[];

  @ApiProperty({ type: [OfflineEstimateDocumentEntity], description: 'The documents of the requested space; empty when no spaceId was given' })
  documents: OfflineEstimateDocumentEntity[];

  @ApiProperty({ example: false, description: 'True when more documents exist than the maximum measured in one call' })
  truncated: boolean;

  constructor(partial: Partial<OfflineEstimateEntity>) {
    Object.assign(this, partial);
  }
}
