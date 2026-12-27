import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MessageCitationEntity } from './message-citation.entity.js';

/**
 * Admin monitoring of conversations (#129, spec §4.5). Privacy choice: admins see the metadata of every
 * conversation of their scope, but the text only of **reported answers** (with the question just before each);
 * the other messages are never returned.
 */

export class MonitoredUserEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  id: string;

  @ApiProperty({ example: 'Jane Dupont' })
  fullName: string;

  @ApiProperty({ example: 'jane.dupont@school.edu' })
  email: string;

  constructor(partial: MonitoredUserEntity) {
    Object.assign(this, partial);
  }
}

export class MonitoredPlaceEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174001' })
  id: string;

  @ApiProperty({ example: 'Lycée Victor Hugo' })
  name: string;

  constructor(partial: MonitoredPlaceEntity) {
    Object.assign(this, partial);
  }
}

/** A conversation in the monitoring list: metadata only, never its messages. */
export class MonitoredConversationEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020', description: 'Conversation UUID' })
  id: string;

  @ApiProperty({ example: 'Derivatives', description: 'Conversation title' })
  title: string;

  @ApiProperty({ type: MonitoredUserEntity, description: 'Who the conversation belongs to' })
  user: MonitoredUserEntity;

  @ApiProperty({ type: MonitoredPlaceEntity, description: 'School of the conversation (through its space)' })
  school: MonitoredPlaceEntity;

  @ApiProperty({ type: MonitoredPlaceEntity, description: 'Space the conversation asks about' })
  space: MonitoredPlaceEntity;

  @ApiProperty({ example: 6, description: 'Number of messages (questions and answers)' })
  messageCount: number;

  @ApiProperty({ example: 1, description: 'Number of reports on its answers' })
  reportCount: number;

  @ApiProperty({ example: '2026-11-20T09:00:00.000Z', description: 'When it started' })
  createdAt: Date;

  @ApiProperty({ example: '2026-11-20T09:05:00.000Z', description: 'Last activity' })
  updatedAt: Date;

  constructor(partial: MonitoredConversationEntity) {
    Object.assign(this, partial);
  }
}

export class PaginatedMonitoredConversationsEntity {
  @ApiProperty({ type: [MonitoredConversationEntity] })
  data: MonitoredConversationEntity[];

  @ApiProperty({ example: 42 })
  total: number;

  @ApiProperty({ example: 1 })
  page: number;

  @ApiProperty({ example: 10 })
  limit: number;

  @ApiProperty({ example: 5 })
  totalPages: number;

  constructor(partial: PaginatedMonitoredConversationsEntity) {
    Object.assign(this, partial);
  }
}

/** A report on an answer, with who made it. */
export class MonitoredReportEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174025' })
  id: string;

  @ApiProperty({ example: 'incorrect_citation', description: 'Reason of the report' })
  reason: string;

  @ApiPropertyOptional({ example: 'The formula on page 14 is cited wrongly.', nullable: true, type: String })
  feedback: string | null;

  @ApiProperty({ type: MonitoredUserEntity, description: 'Who reported the answer' })
  reporter: MonitoredUserEntity;

  @ApiProperty({ example: '2026-11-20T09:10:00.000Z' })
  createdAt: Date;

  constructor(partial: MonitoredReportEntity) {
    Object.assign(this, partial);
  }
}

/** The question a reported answer replies to: the user's message just before it. */
export class MonitoredQuestionEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174030' })
  id: string;

  @ApiProperty({ example: 'What is a derivative?' })
  content: string;

  @ApiProperty({ example: '2026-11-20T09:00:00.000Z' })
  createdAt: Date;

  constructor(partial: MonitoredQuestionEntity) {
    Object.assign(this, partial);
  }
}

/** A reported answer, as admins may read it: the answer, its question, its sources and the reports. */
export class ReportedAnswerEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174021', description: 'Answer (message) UUID' })
  id: string;

  @ApiProperty({ example: 'A derivative measures a rate of change [1].', description: 'Answer text with citation markers' })
  content: string;

  @ApiProperty({ example: 'mock-rag-v1' })
  modelUsed: string;

  @ApiProperty({ example: false })
  notEnoughEvidence: boolean;

  @ApiProperty({ type: [MessageCitationEntity], description: 'Sources of the answer (chat contract, #119)' })
  citations: MessageCitationEntity[];

  @ApiPropertyOptional({
    example: {
      userId: '123e4567-e89b-12d3-a456-426614174000',
      schoolIds: ['123e4567-e89b-12d3-a456-426614174001'],
      roleNames: ['STUDENT'],
      roleIds: ['123e4567-e89b-12d3-a456-426614174003'],
      groupIds: ['123e4567-e89b-12d3-a456-426614174002'],
      allowAllSchools: false,
    },
    nullable: true,
    type: Object,
    description: 'Access-context snapshot stored when the answer was generated (#126)',
  })
  authSnapshot?: Record<string, unknown> | null;

  @ApiProperty({ type: MonitoredQuestionEntity, nullable: true, description: 'The question it answers, if any' })
  question: MonitoredQuestionEntity | null;

  @ApiProperty({ type: [MonitoredReportEntity], description: 'Reports on this answer, oldest first' })
  reports: MonitoredReportEntity[];

  @ApiProperty({ example: '2026-11-20T09:00:05.000Z' })
  createdAt: Date;

  constructor(partial: ReportedAnswerEntity) {
    Object.assign(this, partial);
  }
}

/** `GET /conversations/monitoring/{id}`: the conversation's metadata and only its reported answers. */
export class MonitoredConversationDetailEntity extends MonitoredConversationEntity {
  @ApiProperty({ type: [ReportedAnswerEntity], description: 'Reported answers, in conversation order' })
  reportedAnswers: ReportedAnswerEntity[];

  constructor(partial: MonitoredConversationDetailEntity) {
    super(partial);
    this.reportedAnswers = partial.reportedAnswers;
  }
}
