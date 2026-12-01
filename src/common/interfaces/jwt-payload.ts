import type { SocialProvider } from '../../database/schema/users.schema';

export interface IJwtPayload {
  sub: string;
  email: string | null;
  socialProvider?: SocialProvider;
  purpose?: 'access' | 'refresh';
}

export interface IRefreshPayload extends IJwtPayload {
  jti: string;
}

export interface IAuthUser {
  id: string;
  email: string | null;
  socialProvider?: SocialProvider | null;
}
