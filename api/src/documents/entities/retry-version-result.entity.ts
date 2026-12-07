import { ApiProperty } from '@nestjs/swagger';

/** Response returned when a document manager retries a failed version (#235). */
export class RetryVersionResultEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'Document UUID' })
  documentId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Document version UUID' })
  versionId: string;

  @ApiProperty({ example: 'error', description: 'Previous version status before retry' })
  from: string;

  @ApiProperty({ example: 'pending', description: 'New version status queued for reprocessing' })
  status: string;

  @ApiProperty({ example: '2026-12-07T12:00:00.000Z', description: 'Timestamp when retry was queued' })
  statusChangedAt: Date;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174099', description: 'New processing job UUID' })
  processingJobId: string;

  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174088',
    nullable: true,
    type: String,
    description: 'Transactional outbox event UUID queued for RAG dispatch',
  })
  outboxEventId: string | null;

  constructor(partial: Partial<RetryVersionResultEntity>) {
    Object.assign(this, partial);
  }
}
