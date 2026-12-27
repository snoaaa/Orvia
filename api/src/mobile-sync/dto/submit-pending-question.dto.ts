import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';
import { IsQuestionText, QUESTION_MAX_LENGTH } from '../../conversations/utils/question-text.util.js';

export class SubmitPendingQuestionDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174040', description: 'Device UUID' })
  @IsString()
  @IsNotEmpty()
  deviceId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020', description: 'Target conversation UUID' })
  @IsString()
  @IsNotEmpty()
  conversationId: string;

  @ApiProperty({
    example: 'Could you give an intuition on cross-entropy loss?',
    description: 'Queued question, with the same rules as a question asked online',
    minLength: 1,
    maxLength: QUESTION_MAX_LENGTH,
  })
  @IsQuestionText()
  content: string;
}
