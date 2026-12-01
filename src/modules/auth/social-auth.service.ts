import {
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { JWTVerifyGetKey } from 'jose';
import { socialProviders } from '../../database/schema/users.schema';
import type { SocialProvider } from '../../database/schema/users.schema';
import {
  SocialAuthCompleteDTO,
  SocialAuthStartDTO,
} from './dtos/social-auth.dto';

const providers = {
  google: {
    authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    keys: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    scope: 'openid email profile',
  },
  telegram: {
    authorization: 'https://oauth.telegram.org/auth',
    token: 'https://oauth.telegram.org/token',
    keys: 'https://oauth.telegram.org/.well-known/jwks.json',
    issuers: ['https://oauth.telegram.org'],
    scope: 'openid profile',
  },
};

export interface SocialIdentity {
  provider: SocialProvider;
  subject: string;
  email: string | null;
  fullName: string;
}

interface SocialState {
  provider: SocialProvider;
  challenge: string;
  nonce: string;
}

@Injectable()
export class SocialAuthService {
  private readonly signingKeys = new Map<SocialProvider, JWTVerifyGetKey>();

  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
  ) {}

  enabledProviders(): SocialProvider[] {
    return socialProviders.filter((provider) => this.credentials(provider));
  }

  async start({ provider, codeChallenge }: SocialAuthStartDTO) {
    const { clientId, redirectUri } = this.requireCredentials(provider);
    const nonce = randomBytes(32).toString('base64url');
    const state = await this.jwt.signAsync(
      { provider, challenge: codeChallenge, nonce },
      { secret: this.stateKey(), algorithm: 'HS256', expiresIn: '10m' },
    );

    const config = providers[provider];
    const url = new URL(config.authorization);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: config.scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      ...(provider === 'google' ? { nonce, prompt: 'select_account' } : {}),
    }).toString();
    return { authorizationUrl: url.href, state };
  }

  async callback(
    state: unknown,
    code: unknown,
    error: unknown,
  ): Promise<string> {
    await this.readState(state);
    const url = new URL('apsarawallet-auth://callback');
    url.searchParams.set('state', state as string);
    if (error === 'access_denied') {
      url.searchParams.set('error', 'cancelled');
    } else if (
      !error &&
      typeof code === 'string' &&
      code &&
      code.length <= 2048
    ) {
      url.searchParams.set('code', code);
    } else {
      url.searchParams.set('error', 'failed');
    }
    return url.href;
  }

  async complete(dto: SocialAuthCompleteDTO): Promise<SocialIdentity> {
    const { provider, challenge, nonce } = await this.readState(dto.state);
    if (
      createHash('sha256').update(dto.codeVerifier).digest('base64url') !==
      challenge
    ) {
      throw new UnauthorizedException('Invalid or expired social sign-in');
    }
    const { clientId, clientSecret, redirectUri } =
      this.requireCredentials(provider);
    const config = providers[provider];
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code: dto.code,
      code_verifier: dto.codeVerifier,
    });
    const headers: Record<string, string> = {};
    if (provider === 'telegram') {
      const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString(
        'base64',
      );
      headers.authorization = `Basic ${credentials}`;
    } else {
      body.set('client_secret', clientSecret);
    }

    try {
      const response = await fetch(config.token, {
        method: 'POST',
        body,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 500 || response.status === 429) {
        throw new ServiceUnavailableException(
          'Social sign-in is temporarily unavailable',
        );
      }
      if (!response.ok)
        throw new UnauthorizedException('Invalid or expired social sign-in');
      const { id_token: token } = (await response.json()) as {
        id_token?: string;
      };
      if (typeof token !== 'string')
        throw new UnauthorizedException('Invalid or expired social sign-in');

      const { createRemoteJWKSet, jwtVerify } = await import('jose');
      let keys = this.signingKeys.get(provider);
      if (!keys) {
        keys = createRemoteJWKSet(new URL(config.keys));
        this.signingKeys.set(provider, keys);
      }
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer: config.issuers,
        audience: clientId,
        requiredClaims: [
          'exp',
          'iat',
          'sub',
          ...(provider === 'google' ? ['nonce'] : []),
        ],
        maxTokenAge: '10m',
        clockTolerance: 10,
      });
      if (
        typeof payload.sub !== 'string' ||
        !payload.sub ||
        payload.sub.length > 255 ||
        (Array.isArray(payload.aud) &&
          payload.aud.length > 1 &&
          payload.azp !== clientId) ||
        (provider === 'google' && payload.nonce !== nonce)
      ) {
        throw new UnauthorizedException('Invalid or expired social sign-in');
      }
      const email =
        provider === 'google' &&
        payload.email_verified === true &&
        typeof payload.email === 'string' &&
        payload.email.length <= 254
          ? payload.email.toLowerCase()
          : null;
      const fullName =
        typeof payload.name === 'string'
          ? payload.name.trim().slice(0, 120)
          : '';
      return {
        provider,
        subject: payload.sub,
        email,
        fullName:
          fullName || (provider === 'google' ? 'Google user' : 'Telegram user'),
      };
    } catch (error) {
      if (
        error instanceof ServiceUnavailableException ||
        error instanceof UnauthorizedException
      )
        throw error;
      if (
        error instanceof TypeError ||
        (error instanceof Error && error.name === 'TimeoutError')
      ) {
        throw new ServiceUnavailableException(
          'Social sign-in is temporarily unavailable',
        );
      }
      throw new UnauthorizedException('Invalid or expired social sign-in');
    }
  }

  private async readState(state: unknown): Promise<SocialState> {
    try {
      if (typeof state === 'string' && state.length <= 1024) {
        return await this.jwt.verifyAsync<SocialState>(state, {
          secret: this.stateKey(),
          algorithms: ['HS256'],
        });
      }
    } catch {
      // Expired, malformed or issued by a different environment.
    }
    throw new UnauthorizedException('Invalid or expired social sign-in');
  }

  private stateKey(): Buffer {
    return createHmac(
      'sha256',
      this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
    )
      .update('apsara-wallet-social-auth-state')
      .digest();
  }

  private credentials(provider: SocialProvider) {
    const prefix = provider.toUpperCase();
    const clientId = this.config
      .get<string>(`${prefix}_OAUTH_CLIENT_ID`)
      ?.trim();
    const clientSecret = this.config
      .get<string>(`${prefix}_OAUTH_CLIENT_SECRET`)
      ?.trim();
    const redirectUri = this.config
      .get<string>('SOCIAL_OAUTH_REDIRECT_URI')
      ?.trim();
    if (!clientId || !clientSecret || !redirectUri) return null;
    const url = URL.parse(redirectUri);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/api/v1/auth/social/callback'
    )
      return null;
    return { clientId, clientSecret, redirectUri };
  }

  private requireCredentials(provider: SocialProvider) {
    const credentials = this.credentials(provider);
    if (!credentials)
      throw new ServiceUnavailableException(
        'Social sign-in is temporarily unavailable',
      );
    return credentials;
  }
}
