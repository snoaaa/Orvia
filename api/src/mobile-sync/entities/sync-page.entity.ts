import { ApiExtraModels, ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { SyncEntityType } from '@prisma/client';
import { ConversationEntity } from '../../conversations/entities/conversation.entity.js';
import { MessageEntity } from '../../conversations/entities/message.entity.js';
import { DocumentEntity } from '../../documents/entities/document.entity.js';
import { DocumentVersionEntity } from '../../documents/entities/document-version.entity.js';
import { SpaceEntity } from '../../documents/entities/space.entity.js';

export class SyncAccessSchoolEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174001', description: 'School UUID' })
  id: string;

  @ApiProperty({ example: 'Faculty of Science', description: 'School name' })
  name: string;
}

/** What the user is allowed to do (#285), so the app can update its menus. Same values as `GET /auth/me`. */
export class SyncAccessEntity {
  @ApiProperty({ example: ['STUDENT'], type: [String], description: 'Role names' })
  roles: string[];

  @ApiProperty({ example: ['documents:read', 'spaces:read'], type: [String], description: 'Permission codes' })
  permissions: string[];

  @ApiProperty({ type: [SyncAccessSchoolEntity], description: 'Schools where the user has a role' })
  schools: SyncAccessSchoolEntity[];

  constructor(partial: Partial<SyncAccessEntity>) {
    Object.assign(this, partial);
  }
}

/** A document with every version the user may open, newest first. */
export class SyncDocumentEntity extends DocumentEntity {
  @ApiProperty({
    type: [DocumentVersionEntity],
    description: 'The versions the user may open, newest first: only available ones, unless they manage the document',
  })
  versions: DocumentVersionEntity[];

  constructor(partial: Partial<SyncDocumentEntity>) {
    super(partial);
    this.versions = partial.versions ?? [];
  }
}

/** A saved answer. The answer itself is the `message` with this id, sent in the same sync. */
export class SyncSavedAnswerEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174024', description: 'Saved answer UUID' })
  id: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174021', description: 'Message UUID' })
  messageId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020', description: 'Conversation UUID' })
  conversationId: string;

  @ApiProperty({ example: 'Quantum Mechanics Intro', description: 'Conversation title' })
  conversationTitle: string;

  @ApiProperty({ example: '2026-10-17T12:00:00.000Z', description: 'Creation timestamp' })
  createdAt: Date;

  @ApiProperty({ example: '2026-10-17T12:00:00.000Z', description: 'Last update timestamp' })
  updatedAt: Date;

  constructor(partial: Partial<SyncSavedAnswerEntity>) {
    Object.assign(this, partial);
  }
}

export type SyncData =
  | SyncAccessEntity
  | SpaceEntity
  | SyncDocumentEntity
  | ConversationEntity
  | MessageEntity
  | SyncSavedAnswerEntity;

const DATA_TYPES = [
  SyncAccessEntity,
  SpaceEntity,
  SyncDocumentEntity,
  ConversationEntity,
  MessageEntity,
  SyncSavedAnswerEntity,
];

@ApiExtraModels(...DATA_TYPES)
export class SyncItemEntity {
  @ApiProperty({ enum: SyncEntityType, example: 'document' })
  entityType: SyncEntityType;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'UUID of the space, document, ... (of the user, for `access`)' })
  entityId: string;

  @ApiProperty({
    enum: ['upsert', 'delete'],
    description: '`upsert`: add it, or replace the copy on the device. `delete`: remove it from the device, if it is there',
  })
  operation: 'upsert' | 'delete';

  @ApiProperty({
    nullable: true,
    description: 'The current content, in the shape of its `entityType`; null for a `delete`',
    oneOf: DATA_TYPES.map((type) => ({ $ref: getSchemaPath(type) })),
  })
  data: SyncData | null;

  constructor(partial: Partial<SyncItemEntity>) {
    Object.assign(this, partial);
  }
}

export class SyncPageEntity {
  @ApiProperty({ type: [SyncItemEntity], description: 'Apply them in this order: a parent comes before its children' })
  changes: SyncItemEntity[];

  @ApiProperty({
    description: 'Save it together with the changes of this page, then send it as `cursor` in the next call. Opaque',
  })
  nextCursor: string;

  @ApiProperty({ description: 'More changes are waiting: call again now with `nextCursor`' })
  hasMore: boolean;

  @ApiProperty({
    description:
      'The cursor is no longer known, so everything is sent again from the start: empty the synced data on the device before applying this page',
  })
  reset: boolean;

  constructor(partial: Partial<SyncPageEntity>) {
    Object.assign(this, partial);
  }
}
