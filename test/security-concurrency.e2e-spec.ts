import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { eq, sql } from 'drizzle-orm';
import { App } from 'supertest/types';
import { DRIZZLE, DrizzleDB } from '../src/database/database.module';
import {
  recurringRules,
  refreshTokens,
  transactions,
  users,
  wallets,
} from '../src/database/schema';
import { RecurringService } from '../src/modules/recurring/recurring.service';
import { api, categoryIds, createApp, registerUser } from './support/app';

describe('security and concurrency regressions (real Postgres)', () => {
  let app: INestApplication<App>;
  let db: DrizzleDB;
  let user: Awaited<ReturnType<typeof registerUser>>;
  let userId: string;
  let food: string;
  beforeAll(async () => {
    app = await createApp();
    db = app.get(DRIZZLE);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    user = await registerUser(app);
    userId = (await api(app, user.accessToken).get('/auth/me')).body
      .id as string;
    food = (await categoryIds(app, user.accessToken)).food;
  });
  afterEach(async () => {
    // Reset tests change the password; clean up via SQL in the isolated DB.
    await db.delete(transactions).where(eq(transactions.userId, userId));
    await db.delete(recurringRules).where(eq(recurringRules.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  async function wallet(balance = 1000) {
    const res = await api(app, user.accessToken)
      .post('/wallets', {
        name: 'Same name',
        kind: 'cash',
        balanceKhr: balance,
      })
      .expect(201);
    return res.body.id as string;
  }
  async function expense(walletId: string, amountKhr = 100) {
    return (
      await api(app, user.accessToken)
        .post('/transactions', {
          walletId,
          categoryId: food,
          title: 'Expense',
          type: 'expense',
          amountKhr,
          date: new Date().toISOString(),
        })
        .expect(201)
    ).body.id as string;
  }
  async function balance(id: string) {
    return (await api(app, user.accessToken).get(`/wallets/${id}`).expect(200))
      .body.balanceKhr as number;
  }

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

  it('preserves the ledger balance when two edits read the same transaction', async () => {
    const w = await wallet();
    const id = await expense(w);
    const statuses = await contend(
      (tx) =>
        tx
          .select()
          .from(transactions)
          .where(eq(transactions.id, id))
          .for('update'),
      () =>
        Promise.all(
          [600, 800].map((amountKhr) =>
            api(app, user.accessToken)
              .patch(`/transactions/${id}`, { amountKhr })
              .then((r) => r.status),
          ),
        ),
    );
    expect(statuses).toEqual([200, 200]);
    const tx = await api(app, user.accessToken)
      .get(`/transactions/${id}`)
      .expect(200);
    expect(await balance(w)).toBe(1000 - Number(tx.body.amountKhr));
  });

  it('reverses a deleted expense only once', async () => {
    const w = await wallet();
    const id = await expense(w);
    const statuses = await contend(
      (tx) =>
        tx
          .select()
          .from(transactions)
          .where(eq(transactions.id, id))
          .for('update'),
      () =>
        Promise.all(
          [1, 2].map(() =>
            api(app, user.accessToken)
              .delete(`/transactions/${id}`)
              .then((r) => r.status),
          ),
        ),
    );
    expect(statuses.sort()).toEqual([200, 404]);
    expect(await balance(w)).toBe(1000);
  });

  it('serializes simultaneous transfers against available source funds', async () => {
    const source = await wallet(100);
    const targets = [await wallet(0), await wallet(0)];
    const statuses = await contend(
      (tx) =>
        tx.select().from(wallets).where(eq(wallets.id, source)).for('update'),
      () =>
        Promise.all(
          targets.map((toWalletId) =>
            api(app, user.accessToken)
              .post('/transfers', {
                fromWalletId: source,
                toWalletId,
                amountKhr: 80,
                date: new Date().toISOString(),
              })
              .then((r) => r.status),
          ),
        ),
    );
    expect(statuses.sort()).toEqual([201, 400]);
    expect(await balance(source)).toBe(20);
    expect(
      (await Promise.all([source, ...targets].map(balance))).reduce(
        (a, b) => a + b,
        0,
      ),
    ).toBe(100);
  });

  it('posts one occurrence when app and scheduler run the same rule together', async () => {
    const w = await wallet();
    const rule = await api(app, user.accessToken)
      .post('/recurring', {
        walletId: w,
        categoryId: food,
        title: 'Recurring expense',
        amountKhr: 100,
        type: 'expense',
        frequency: 'weekly',
        nextDue: new Date(Date.now() - 3600000).toISOString(),
      })
      .expect(201);
    await contend(
      (tx) =>
        tx
          .select()
          .from(recurringRules)
          .where(eq(recurringRules.id, rule.body.id as string))
          .for('update'),
      () =>
        Promise.all([
          api(app, user.accessToken)
            .post('/recurring/run')
            .then((r) => {
              expect(r.status).toBe(201);
            }),
          app.get(RecurringService).runDueAllIfLeader(),
        ]),
    );
    expect(await balance(w)).toBe(900);
    const rows = await db
      .select()
      .from(transactions)
      .where(eq(transactions.userId, userId));
    expect(rows).toHaveLength(1);
  });

  it('assigns midnight Cambodia expenses to the same budget month as mobile', async () => {
    const w = await wallet();
    await api(app, user.accessToken)
      .post('/budgets', { categoryId: food, month: '2026-11', limitKhr: 1000 })
      .expect(201);
    for (const [date, amountKhr] of [
      ['2026-10-31T16:59:59.999Z', 10],
      ['2026-10-31T17:00:00.000Z', 20],
      ['2026-11-30T16:59:59.999Z', 30],
      ['2026-11-30T17:00:00.000Z', 40],
    ] as const) {
      await api(app, user.accessToken)
        .post('/transactions', {
          walletId: w,
          categoryId: food,
          title: 'Boundary',
          type: 'expense',
          date,
          amountKhr,
        })
        .expect(201);
    }
    const budgets = await api(app, user.accessToken)
      .get('/budgets?month=2026-11')
      .expect(200);
    expect(budgets.body.budgets[0].spentKhr).toBe(50);
  });

  it('keeps recurring anchors through February and unrelated edits', async () => {
    const walletId = await wallet();
    const client = api(app, user.accessToken);
    for (const day of [29, 31]) {
      await client
        .post('/recurring', {
          walletId,
          categoryId: food,
          title: `Monthly ${day}`,
          amountKhr: 10,
          type: 'expense',
          frequency: 'monthly',
          nextDue: `2027-01-${day}T00:00:00+07:00`,
        })
        .expect(201);
    }

    const recurring = app.get(RecurringService);
    await recurring.runDue(userId, new Date('2027-02-01T00:00:00+07:00'));
    const rules = await recurring.list(userId);
    expect(rules.map((rule) => rule.anchorDay).sort()).toEqual([29, 31]);
    for (const rule of rules) {
      expect(rule.nextDue.toISOString()).toBe('2027-02-27T17:00:00.000Z');
      await client
        .patch(`/recurring/${rule.id}`, {
          amountKhr: 15,
          // Older app versions send back the displayed date.
          nextDue: rule.nextDue.toISOString(),
        })
        .expect(200)
        .expect((res) => expect(res.body.anchorDay).toBe(rule.anchorDay));
    }

    await recurring.runDue(userId, new Date('2027-04-01T00:00:00+07:00'));
    const dates = await db
      .select({ date: transactions.date })
      .from(transactions)
      .where(eq(transactions.userId, userId));
    expect(dates.map(({ date }) => date.toISOString()).sort()).toEqual([
      '2027-01-28T17:00:00.000Z',
      '2027-01-30T17:00:00.000Z',
      '2027-02-27T17:00:00.000Z',
      '2027-02-27T17:00:00.000Z',
      '2027-03-28T17:00:00.000Z',
      '2027-03-30T17:00:00.000Z',
    ]);
    await client
      .patch(`/recurring/${rules[0].id}`, {
        nextDue: '2027-04-15T00:00:00+07:00',
      })
      .expect(200)
      .expect((res) => expect(res.body.anchorDay).toBe(15));
  });

  it('uses both timestamp precision and ID to continue transaction history', async () => {
    const walletId = await wallet();
    const client = api(app, user.accessToken);
    const tied = [await expense(walletId), await expense(walletId)]
      .sort()
      .reverse();
    const older = await expense(walletId);
    const date = '2026-10-31T17:00:00.000002Z';
    await db.execute(sql`
      update ${transactions} set date = ${date}::timestamptz
      where id in (${tied[0]}::uuid, ${tied[1]}::uuid)
    `);
    await db.execute(sql`
      update ${transactions} set date = '2026-10-31T17:00:00.000001Z'::timestamptz
      where id = ${older}::uuid
    `);
    const first = await client.get('/transactions?limit=1').expect(200);
    expect(first.body.data[0].id).toBe(tied[0]);
    expect(first.body.meta.totalPages).toBe(3);
    expect(first.body.meta.nextCursor).toBe(`${date}|${tied[0]}`);

    // A mutation ahead of the cursor should never shift the remaining pages.
    await expense(walletId);
    await client.delete(`/transactions/${tied[0]}`).expect(200);
    const second = await client
      .get(
        `/transactions?limit=1&cursor=${encodeURIComponent(first.body.meta.nextCursor as string)}`,
      )
      .expect(200);
    expect(second.body.data[0].id).toBe(tied[1]);
    const third = await client
      .get(
        `/transactions?limit=1&cursor=${encodeURIComponent(second.body.meta.nextCursor as string)}`,
      )
      .expect(200);
    expect(third.body.data[0].id).toBe(older);
    expect(third.body.meta.nextCursor).toBeNull();
    await client.get('/transactions?cursor=invalid').expect(400);
  });
});
