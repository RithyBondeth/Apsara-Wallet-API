import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { eq, sql } from 'drizzle-orm';
import { App } from 'supertest/types';
import { DRIZZLE, DrizzleDB } from '../src/database/database.module';
import { refreshTokens, users } from '../src/database/schema';
import { api, createApp, registerUser } from './support/app';

describe('auth concurrency (e2e)', () => {
  let app: INestApplication<App>;
  let db: DrizzleDB;
  let user: Awaited<ReturnType<typeof registerUser>>;
  let userId: string;
  beforeAll(async () => {
    app = await createApp();
    db = app.get(DRIZZLE);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    user = await registerUser(app);
    userId = (await api(app, user.accessToken).get('/auth/me')).body
      .id as string;
  });
  afterEach(async () => {
    // Password reset changes the credentials, so clean up by account ID.
    await db.delete(users).where(eq(users.id, userId));
  });

  /** Hold a real row lock until BOTH requests reach the database. This forces
   * the stale-read interleaving that a simple Promise.all can miss. */
  async function contend<T>(
    lock: (
      tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    ) => PromiseLike<unknown>,
    actions: () => Promise<T>,
  ): Promise<T> {
    let ready!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await lock(tx);
      ready();
      await gate;
    });
    await started;
    const pending = actions();
    try {
      const deadline = Date.now() + 8000;
      while (true) {
        const res = await db.execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `);
        if (res.rows[0].waiting >= 2) break;
        if (Date.now() > deadline)
          throw new Error('Concurrent requests did not reach the lock');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
      await holder;
    }
    return pending;
  }

  it('rejects reset challenges and reset-purpose JWTs as bearer credentials', async () => {
    const reset = await api(app)
      .post('/auth/forgot-password', { email: user.email })
      .expect(200);
    await api(app, reset.body.resetToken as string)
      .get('/wallets')
      .expect(401);
    const key = app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET');
    const token = new JwtService().sign(
      { sub: userId, email: user.email, purpose: 'reset' },
      { secret: key },
    );
    await api(app, token).get('/wallets').expect(401);
  });

  it('consumes a reset link once even when two requests submit it together', async () => {
    const reset = await api(app)
      .post('/auth/forgot-password', { email: user.email })
      .expect(200);
    const responses = await contend(
      (tx) => tx.select().from(users).where(eq(users.id, userId)).for('update'),
      () =>
        Promise.all(
          [1, 2].map(() =>
            api(app)
              .post('/auth/reset-password', {
                token: reset.body.resetToken as string,
                newPassword: 'An0therStrongPass!',
              })
              .then((r) => r.status),
          ),
        ),
    );
    expect(responses.sort()).toEqual([200, 401]);
    await api(app)
      .post('/auth/reset-password', {
        token: reset.body.resetToken as string,
        newPassword: 'YetAn0therPass!',
      })
      .expect(401);
    await api(app)
      .post('/auth/refresh', { refreshToken: user.refreshToken })
      .expect(401);
  });

  it('invalidates an older reset link when a new one is issued', async () => {
    const first = await api(app)
      .post('/auth/forgot-password', { email: user.email })
      .expect(200);
    await api(app)
      .post('/auth/forgot-password', { email: user.email })
      .expect(200);
    await api(app)
      .post('/auth/reset-password', {
        token: first.body.resetToken as string,
        newPassword: 'An0therStrongPass!',
      })
      .expect(401);
  });

  it('rotates a refresh session exactly once under simultaneous use', async () => {
    const responses = await contend(
      (tx) =>
        tx
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.userId, userId))
          .for('update'),
      () =>
        Promise.all(
          [1, 2].map(() =>
            api(app)
              .post('/auth/refresh', { refreshToken: user.refreshToken })
              .then((r) => r),
          ),
        ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = responses.find((r) => r.status === 200)!;
    await api(app)
      .post('/auth/refresh', {
        refreshToken: winner.body.refreshToken as string,
      })
      .expect(200);
  });
});
