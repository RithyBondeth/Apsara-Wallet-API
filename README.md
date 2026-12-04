<div align="center">

# Apsara Wallet — API

**The backend for Apsara Wallet, a personal finance app built for Cambodia with dual-currency (KHR/USD) support.**

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-E0234E?style=for-the-badge&logo=nestjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)
![Drizzle ORM](https://img.shields.io/badge/Drizzle_ORM-C5F74F?style=for-the-badge&logo=drizzle&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-FFCA28?style=for-the-badge&logo=firebase&logoColor=white)

</div>

---

## Overview

Apsara Wallet API is the NestJS backend for [Apsara Wallet](https://github.com/RithyBondeth/Apsara-Wallet-Mobile). It owns the ledger: wallets in KHR and USD, transactions and transfers, categories, budgets, savings goals, recurring rules, an in-app notification inbox, exchange rates, and JWT authentication with email password reset. All routes are served under `/api/v1`.

## Features

- **Multi-currency wallets** (KHR and USD) that can be reordered.
- **Ledger:** transactions and balance-safe wallet-to-wallet transfers.
- **Categories, budgets with alert thresholds, and savings goals** with an add-funds flow.
- **Recurring transactions** materialized by an hourly scheduler, with catch-up and a cap.
- **Notifications:** an in-app inbox with read state, device tokens, and Firebase Cloud Messaging push.
- **KHR/USD exchange rates.**
- **Authentication:** register, login, refresh, logout, profile, change password, password reset (Resend email), and account deletion.
- **Feedback** collection and health checks.
- **Hardening:** request validation, rate limiting, and per-user tenant isolation, all enforced by e2e tests.
- **Swagger docs** in development.

## Tech Stack

| Area | Technology |
| --- | --- |
| Framework | NestJS |
| Language | TypeScript |
| Database | PostgreSQL 16, Drizzle ORM |
| Authentication | JWT (access and refresh tokens) |
| Notifications | Firebase Cloud Messaging |
| Email | Resend |
| Testing | Jest (unit and e2e) |
| Deployment | Docker, Railway, GitHub Actions CI |

Ledger amounts and balances are authoritative in whole KHR. Mobile USD entry
uses the same best-known rate as its display (live, cached, then 4,100 fallback);
USD figures are current equivalents, not preserved original-dollar amounts.
`/wallets/summary` derives USD from KHR and includes its `khrPerUsd` rate. The
stored `wallets.balanceUsd` column is legacy; clients should derive USD from
`balanceKhr`, not treat that column as a second ledger.

Monthly budgets and alerts use the **Asia/Phnom_Penh** calendar (UTC+07), with
half-open UTC bounds. For example, November starts on October 31 at 17:00 UTC.

Monthly recurring rules also use the Cambodia calendar. Migration
`0010_recurring-anchor-day` initializes existing rules from their saved next
due date. To correct an already shifted rule, edit its next due date in the app.

## Security and concurrency upgrade

Apply migration `0008_single-use-password-reset` before starting this version
(the Docker startup migrator does this automatically). Reset links now contain
random, 15-minute, single-use challenges; only SHA-256 digests are stored. Older
JWT reset links are invalid after the upgrade; request a new link. Issuing a
new link or changing the password invalidates outstanding reset challenges.

Access JWTs carry `purpose: access`. Existing clients can rotate a legacy
refresh token for a new access JWT; refresh-token consumption and replacement
commit together. Password reset/change revokes refresh sessions; existing
access tokens still last until their normal expiry.

Transaction edit/delete reads are locked inside the balance transaction.
Transfers lock their wallets in UUID order before checking available funds.
Every recurring runner re-reads each due rule under a row lock, including app
launches, so the scheduler advisory lock is no longer the only duplicate guard.
The HTTP regression suite forces competing requests to wait on actual Postgres
locks before releasing them; it verifies these financial and auth invariants.

## Requirements

- Node 20+
- Docker (for the local Postgres) — or any Postgres 16 you can point
  `DATABASE_URL` at

## Run it locally

```bash
git clone https://github.com/RithyBondeth/Apsara-Wallet-API.git
cd Apsara-Wallet-API
cp .env.example .env      # defaults work as-is for local dev
npm install
npm run docker:up         # Postgres 16 on localhost:5432
npm run db:migrate        # apply drizzle/ migrations
npm run db:seed           # optional: demo user + sample ledger
npm run start:dev         # http://localhost:3010/api/v1
```

The dev port is **3010**, not 3000 — the sibling Apsara Talent services own
3000/3001/3005 on a dev machine. The mobile app's `.env.dev` already points at
3010.

Health check: `GET /api/v1/health`. Swagger is at `/docs` in development
(set `SWAGGER_ENABLED=true` to expose it in production).

## Google and Telegram sign-in

Apply the database migrations with `npm run db:migrate`. Set
`SOCIAL_OAUTH_REDIRECT_URI` to the public HTTPS URL ending in
`/api/v1/auth/social/callback`, and register that exact URL with each provider.

- **Google** — Create a Web application OAuth client in Google Cloud and set
  `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
  [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect#appsetup)
- **Telegram** — Configure the bot's Web Login settings in BotFather. Keep
  the default RS256 signing algorithm and set `TELEGRAM_OAUTH_CLIENT_ID` and
  `TELEGRAM_OAUTH_CLIENT_SECRET` from the Web Login settings.
  [Telegram Login setup](https://core.telegram.org/bots/telegram-login)

The API advertises each configured provider to the mobile app. Social accounts
use the provider's stable account identifier. If a verified Google email already
belongs to a wallet, the user signs in with their original method. Telegram
accounts work without an email address.

## Configuration

Everything is read from `.env`; `.env.example` documents every variable.
The ones you will actually touch:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | Token signing keys — generate fresh ones for anything non-local |
| `RECURRING_SCHEDULER_ENABLED` | Hourly cron that materialises recurring transactions (default on) |
| `RESEND_API_KEY` / `RESEND_FROM` / `PASSWORD_RESET_URL` | Password-reset email. Unset → dev returns the reset token in the response instead |
| `FIREBASE_SERVICE_ACCOUNT` | FCM push delivery. Unset → push is skipped, the in-app inbox still works |
| `CORS_ORIGINS` | Browser origins allowed through CORS. Native clients never need this |

## Project layout

```
src/
├── main.ts              # bootstrap, global prefix, Swagger, validation pipe
├── app.module.ts
├── common/              # decorators, enums, shared interfaces
├── config/              # env validation
├── database/            # Drizzle schema, migrations runner, seeding/
└── modules/
    ├── auth/            # register, login, refresh, logout, /me, change/reset password
    ├── wallets/         # wallets + reorder
    ├── transactions/    # ledger entries
    ├── transfers/       # wallet-to-wallet moves (balance-safe)
    ├── categories/
    ├── budgets/
    ├── savings-goals/   # goals + add-funds
    ├── recurring/       # rules + the materialisation cron
    ├── notifications/   # inbox, read state, device tokens, FCM push
    ├── fx/              # KHR/USD rates
    ├── feedback/
    ├── email/           # Resend transport
    └── health/
```

Each module follows the same shape: `*.controller.ts` (thin, typed against an
`I*Controller` interface), `*.service.ts` (all business rules), `dtos/`.

## Database

Schema lives in `src/database/schema`; migrations in `drizzle/`.

```bash
npm run db:generate   # write a new migration from schema changes
npm run db:migrate    # apply pending migrations
npm run db:push       # dev only: sync schema without a migration
npm run db:studio     # Drizzle Studio
```

Migrations also run automatically before every production boot
(`npm run db:migrate:prod`), so a bad migration fails the health check
instead of serving traffic.

## Tests

```bash
npm run lint          # eslint --fix
npm test              # unit specs, no database needed
npm run test:e2e      # real HTTP suite against a live Postgres
```

Unit specs sit next to the code (`src/modules/**/*.spec.ts`) and run in
about a second. They drive the services against `test/support/fake-db.ts`,
a recording stand-in for the Drizzle handle: tests queue what each query
returns and then assert on the real bound SQL parameters — which wallet an
update targeted, by what signed amount, whether it ran inside a transaction.
This is where the ledger invariants live (balance moves on create / update /
delete / transfer, budget-alert crossing, recurring catch-up and its cap).

The e2e suite (`test/*.e2e-spec.ts`) boots the app and exercises, over real
HTTP: auth; the ledger invariants (transfers, deletes, budgets, recurring,
goals, notifications); throttling; **tenant isolation** (everything user A
owns is 404 / rejected for user B — the guard is per controller, so a new
endpoint that forgets the user scope fails here); the **auth guard sweep**
(every protected route 401s without a token — add new routes to the list in
`auth-guard.e2e-spec.ts`); and **request validation** (the DTO rules and the
whitelist/forbid-unknown pipe). It needs `DATABASE_URL` pointing at a migrated, seeded database — the
local `docker:up` + `db:migrate` + `db:seed` sequence above is enough.

CI (`.github/workflows/ci.yml`) runs lint with zero warnings and the unit
specs first, then builds, migrates and seeds a fresh Postgres, boot-smokes
`dist/main`, and runs the e2e suite.

## Deployment

Ships as a Docker image to Railway; see [DEPLOYMENT.md](DEPLOYMENT.md) for
the one-time project setup, required variables and secret generation.

## Related

- [Apsara-Wallet-Mobile](https://github.com/RithyBondeth/Apsara-Wallet-Mobile) — the Flutter app
- [Apsara-Wallet-Web](https://github.com/RithyBondeth/Apsara-Wallet-Web) — marketing site and the store
  compliance pages (`/privacy`, `/terms`, `/delete-account`, `/support`)

## Author

**Rithy Bondeth** — Full Stack Developer & AI Engineer

[![Portfolio](https://img.shields.io/badge/Portfolio-0A0A0A?style=for-the-badge&logo=vercel&logoColor=white)](https://bondeth.dev)
[![GitHub](https://img.shields.io/badge/GitHub-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/RithyBondeth)
[![LinkedIn](https://img.shields.io/badge/LinkedIn-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/rithy-bondeth-484073282/)

## License

Distributed under the MIT License. See [`LICENSE`](LICENSE) for details.
