import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

/** Self-service profile update payload (`PATCH /profile`, #393). */
export class UpdateMyProfileDto {
  @ApiProperty({
    example: 'Jane M. Doe',
    description: 'Updated display name of the signed-in user',
    minLength: 2,
    maxLength: 191,
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Full name is required' })
  @MinLength(2, { message: 'Full name must be at least 2 characters long' })
  @MaxLength(191, { message: 'Full name must not exceed 191 characters' })
  fullName!: string;
}
