import { INestApplication } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { App } from 'supertest/types';
import { SocialAuthService } from '../src/modules/auth/social-auth.service';
import { api, createApp, deleteUser, registerUser } from './support/app';

describe('social auth (e2e)', () => {
  let app: INestApplication<App>;
  const redirectUri = 'https://api.example.com/api/v1/auth/social/callback';
  const oauthConfig = {
    SOCIAL_OAUTH_REDIRECT_URI: redirectUri,
    GOOGLE_OAUTH_CLIENT_ID: 'google-test-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-test-secret',
    TELEGRAM_OAUTH_CLIENT_ID: '123456789',
    TELEGRAM_OAUTH_CLIENT_SECRET: 'telegram-test-secret',
  };
  const previousEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    for (const [key, value] of Object.entries(oauthConfig)) {
      previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    app = await createApp();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await app?.close();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('returns the configured providers and binds the callback to PKCE', async () => {
    const client = api(app);
    await client.get('/auth/social/providers').expect(200, {
      providers: ['google', 'telegram'],
    });
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(verifier)
      .digest('base64url');
    const start = await client
      .post('/auth/social/start', { provider: 'telegram', codeChallenge })
      .expect(200);
    const { authorizationUrl, state } = start.body as {
      authorizationUrl: string;
      state: string;
    };
    const url = new URL(authorizationUrl);
    expect(url.origin).toBe('https://oauth.telegram.org');
    expect(url.searchParams.get('code_challenge')).toBe(codeChallenge);
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
    const callback = await client
      .get('/auth/social/callback')
      .query({ code: 'auth-code', state })
      .expect(302);
    const appUrl = new URL(callback.headers.location);
    expect(appUrl.protocol).toBe('apsarawallet-auth:');
    expect(appUrl.host).toBe('callback');
    expect(appUrl.searchParams.get('code')).toBe('auth-code');
    expect(appUrl.searchParams.get('state')).toBe(state);
    await client
      .get('/auth/social/callback')
      .query({ code: 'auth-code', state: 'invalid' })
      .expect(401);
    await client
      .post('/auth/social/complete', {
        code: 'auth-code',
        state,
        codeVerifier: randomBytes(32).toString('base64url'),
      })
      .expect(401);
  });

  it('reuses a Telegram account without an email, refreshes it and requires the same account for deletion', async () => {
    const identity = {
      provider: 'telegram' as const,
      subject: randomUUID(),
      email: null,
      fullName: 'Telegram Tester',
    };
    const verify = jest
      .spyOn(app.get(SocialAuthService), 'complete')
      .mockResolvedValue(identity);
    const proof = {
      code: 'test-code',
      state: 'verified-state',
      codeVerifier: 'a'.repeat(43),
    };
    const client = api(app);
    const [first, second] = await Promise.all([
      client.post('/auth/social/complete', proof).expect(200),
      client.post('/auth/social/complete', proof).expect(200),
    ]);
    const firstProfile = await api(app, first.body.accessToken as string)
      .get('/auth/me')
      .expect(200);
    const rotated = await client
      .post('/auth/refresh', { refreshToken: second.body.refreshToken })
      .expect(200);
    const signedIn = api(app, rotated.body.accessToken as string);
    const secondProfile = await signedIn.get('/auth/me').expect(200);
    expect(secondProfile.body).toMatchObject({
      id: firstProfile.body.id as string,
      email: null,
      socialProvider: 'telegram',
    });

    verify.mockResolvedValueOnce({ ...identity, subject: randomUUID() });
    await signedIn.delete('/auth/me/social', proof).expect(400);
    await signedIn.get('/auth/me').expect(200);
    await signedIn.delete('/auth/me/social', proof).expect(200);
    await signedIn.get('/auth/me').expect(401);
  });

  it('keeps an existing wallet separate when a Google account has the same email', async () => {
    const account = await registerUser(app);
    jest.spyOn(app.get(SocialAuthService), 'complete').mockResolvedValue({
      provider: 'google',
      subject: randomUUID(),
      email: account.email,
      fullName: 'Google Tester',
    });
    await api(app)
      .post('/auth/social/complete', {
        code: 'test-code',
        state: 'verified-state',
        codeVerifier: 'a'.repeat(43),
      })
      .expect(409);
    await api(app)
      .post('/auth/login', { email: account.email, password: account.password })
      .expect(200);
    await deleteUser(app, account.accessToken, account.password);
  });
});
