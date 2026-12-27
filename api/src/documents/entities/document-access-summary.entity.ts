import { ApiProperty } from '@nestjs/swagger';
import { DOCUMENT_ACCESS_TARGET_TYPES, type DocumentAccessTargetType } from '../utils/document-visibility.util.js';

/** One target that currently reaches readers. */
export class DocumentAccessSummaryTargetEntity {
  @ApiProperty({ enum: DOCUMENT_ACCESS_TARGET_TYPES, example: 'class', description: 'Kind of target' })
  type: DocumentAccessTargetType;

  @ApiProperty({ example: '6e A', description: 'School, role or group name, or the full name of the user' })
  name: string;
}

/** Who can see a document besides its managers (#277). */
export class DocumentAccessSummaryEntity {
  @ApiProperty({
    example: true,
    description: 'False while no version is available yet: readers do not see the document, whatever its rules',
  })
  readable: boolean;

  @ApiProperty({
    type: () => [DocumentAccessSummaryTargetEntity],
    description:
      'Targets that currently reach readers, oldest first. Empty for a draft. Rules without effect are left out: ' +
      'a deleted group, or a person who no longer has a role in the school',
  })
  targets: DocumentAccessSummaryTargetEntity[];
}
