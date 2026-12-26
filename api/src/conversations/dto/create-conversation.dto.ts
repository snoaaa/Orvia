import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';
import { CONVERSATION_TITLE_MAX_LENGTH } from './update-conversation.dto.js';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Body of POST /conversations (#121): start a new conversation thread owned by the caller. */
export class CreateConversationDto {
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'User UUID initiating the conversation - must match the authenticated user',
  })
  @Transform(trimmed)
  @IsUUID('all')
  userId: string;

  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174011',
    description: 'Target document space UUID - must be visible to the authenticated user',
  })
  @Transform(trimmed)
  @IsUUID('all')
  spaceId: string;

  @ApiProperty({
    example: 'Understanding Gradient Descent & Momentum',
    description: 'Initial conversation topic/title (trimmed, 1-191 characters)',
    maxLength: CONVERSATION_TITLE_MAX_LENGTH,
  })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(CONVERSATION_TITLE_MAX_LENGTH)
  title: string;
}
