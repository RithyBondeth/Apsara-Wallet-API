import { IsIn, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { socialProviders } from '../../../database/schema/users.schema';
import type { SocialProvider } from '../../../database/schema/users.schema';

export class SocialAuthStartDTO {
  @IsIn(socialProviders)
  provider!: SocialProvider;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  codeChallenge!: string;
}

export class SocialAuthCompleteDTO {
  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  code!: string;

  @IsString()
  @MaxLength(1024)
  state!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  codeVerifier!: string;
}
