import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import {
  CAMBODIA_OFFSET_MS,
  reportingDate,
} from '../../common/reporting-period';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import {
  categories,
  recurringRules,
  transactions,
  wallets,
} from '../../database/schema';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationTemplates } from '../notifications/notification-templates';
import { CreateRecurringDto, UpdateRecurringDto } from './dto/recurring.dto';

/** Signed riel effect on a wallet: income adds, expense subtracts. */
function signedAmount(type: string, amountKhr: number): number {
  return type === 'income' ? amountKhr : -amountKhr;
}

/** Never post more than this many catch-up occurrences for one rule in a run. */
const MAX_CATCHUP = 120;

/**
 * Arbitrary application-wide key for the Postgres advisory lock that guards the
 * recurring cron, so only one API instance materializes at a time.
 */
const RUN_LOCK_KEY = 84822917;

/** Preserves the scheduled day across short months on the Cambodia calendar. */
export function nextOccurrence(
  due: Date,
  frequency: string,
  anchorDay = reportingDate(due).getUTCDate(),
): Date {
  if (frequency === 'weekly') {
    return new Date(due.getTime() + 7 * 24 * 60 * 60 * 1000);
  }
  const local = reportingDate(due);
  const month = local.getUTCMonth();
  const lastDay = new Date(local);
  lastDay.setUTCMonth(month + 2, 0);
  local.setUTCMonth(month + 1, Math.min(anchorDay, lastDay.getUTCDate()));
  return new Date(local.getTime() - CAMBODIA_OFFSET_MS);
}

@Injectable()
export class RecurringService {
  private readonly logger = new Logger(RecurringService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly notifications: NotificationsService,
  ) {}

  /** The user's recurring rules, soonest-due first. */
  async list(userId: string) {
    return this.db
      .select()
      .from(recurringRules)
      .where(eq(recurringRules.userId, userId))
      .orderBy(asc(recurringRules.nextDue));
  }

  async findOne(userId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(recurringRules)
      .where(and(eq(recurringRules.id, id), eq(recurringRules.userId, userId)));
    if (!row) throw new NotFoundException('Recurring rule not found');
    return row;
  }

  async create(userId: string, dto: CreateRecurringDto) {
    await this.assertWalletOwned(userId, dto.walletId);
    await this.assertCategoryUsable(userId, dto.categoryId);
    const nextDue = new Date(dto.nextDue);
    const [row] = await this.db
      .insert(recurringRules)
      .values({
        userId,
        walletId: dto.walletId,
        categoryId: dto.categoryId,
        title: dto.title,
        amountKhr: dto.amountKhr,
        type: dto.type,
        frequency: dto.frequency,
        nextDue,
        anchorDay: reportingDate(nextDue).getUTCDate(),
        note: dto.note,
      })
      .returning();
    return row;
  }

  async update(userId: string, id: string, dto: UpdateRecurringDto) {
    if (dto.walletId) await this.assertWalletOwned(userId, dto.walletId);
    if (dto.categoryId) await this.assertCategoryUsable(userId, dto.categoryId);
    const nextDue = dto.nextDue ? new Date(dto.nextDue) : undefined;
    const [row] = await this.db
      .update(recurringRules)
      .set({
        ...dto,
        nextDue,
        // Older clients echo nextDue even on edits that leave the schedule
        // intact. Compare against the current row within the update.
        anchorDay: nextDue
          ? sql`case when ${recurringRules.nextDue} = ${nextDue.toISOString()}::timestamptz
              then ${recurringRules.anchorDay}
              else ${reportingDate(nextDue).getUTCDate()}::smallint end`
          : undefined,
        updatedAt: new Date(),
      })
      .where(and(eq(recurringRules.id, id), eq(recurringRules.userId, userId)))
      .returning();
    if (!row) throw new NotFoundException('Recurring rule not found');
    return row;
  }

  async remove(userId: string, id: string) {
    await this.findOne(userId, id);
    await this.db.delete(recurringRules).where(eq(recurringRules.id, id));
    return { success: true };
  }

  /**
   * Materialize every occurrence that has come due (nextDue <= now) into real
   * ledger transactions for ONE user, moving wallet balances, then advance
   * each rule's nextDue past now. Idempotent between calls: a rule only posts
   * occurrences whose due date has actually passed, and each posting advances
   * the anchor.
   *
   * Catch-up is capped per rule (a long-dormant account never floods the
   * ledger); the cap is reported back so callers can surface it.
   */
  async runDue(userId: string, asOf?: Date) {
    const now = asOf ?? new Date();
    const due = await this.db
      .select()
      .from(recurringRules)
      .where(
        and(
          eq(recurringRules.userId, userId),
          lte(recurringRules.nextDue, now),
        ),
      )
      .orderBy(asc(recurringRules.nextDue));

    const result = await this.materialize(due, now);
    if (result.posted > 0) {
      await this.emitPosted(userId, result.posted);
    }
    return {
      posted: result.posted,
      rulesRun: due.length,
      capped: result.capped,
    };
  }

  /**
   * Materialize due occurrences for EVERY user — the scheduler entry point.
   * Same semantics as [runDue] but not scoped to one user; each rule carries
   * its own userId. Returns the aggregate posted/rulesRun/usersAffected.
   */
  async runDueAll(asOf?: Date) {
    const now = asOf ?? new Date();
    const due = await this.db
      .select()
      .from(recurringRules)
      .where(lte(recurringRules.nextDue, now))
      .orderBy(asc(recurringRules.nextDue));

    const result = await this.materialize(due, now);
    for (const [uid, count] of Object.entries(result.postedByUser)) {
      await this.emitPosted(uid, count);
    }
    const usersAffected = Object.keys(result.postedByUser).length;
    return {
      posted: result.posted,
      rulesRun: due.length,
      capped: result.capped,
      usersAffected,
    };
  }

  /**
   * Scheduler entry point with a cross-instance guard: acquires a Postgres
   * advisory lock for the duration of the run so that when multiple API
   * instances fire the cron at the same tick, only one materializes (the
   * others skip). The lock is transaction-scoped — it auto-releases on commit
   * OR rollback, so a crash mid-run can never leave it stuck. The per-rule
   * work still runs on its own pooled connections/transactions; the outer
   * transaction only holds the lock.
   */
  async runDueAllIfLeader(asOf?: Date) {
    return this.db.transaction(async (tx) => {
      const res = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${RUN_LOCK_KEY}) AS locked`,
      );
      if (res.rows[0]?.locked !== true) {
        // Another instance holds the lock and is running the job.
        return {
          posted: 0,
          rulesRun: 0,
          capped: false,
          usersAffected: 0,
          skipped: true,
        };
      }
      const result = await this.runDueAll(asOf);
      return { ...result, skipped: false };
    });
  }

  /** Notify a user that recurring occurrences posted (never breaks the run). */
  private async emitPosted(userId: string, count: number) {
    try {
      await this.notifications.emit(
        userId,
        NotificationTemplates.recurringPosted(count),
      );
    } catch (err) {
      this.logger.error('Failed to emit recurring notification', err as Error);
    }
  }

  /**
   * Shared core: posts each due rule's missed occurrences atomically (one DB
   * transaction per rule so a single rule's failure can't corrupt the rest),
   * moving that rule's wallet and advancing its nextDue. userId is read from
   * each rule, so this works whether called for one user or all.
   */
  private async materialize(
    due: (typeof recurringRules.$inferSelect)[],
    now: Date,
  ) {
    let posted = 0;
    let capped = false;
    const postedByUser: Record<string, number> = {};

    for (const candidate of due) {
      await this.db.transaction(async (tx) => {
        // All entry points (cron, app launch, multiple devices) re-read under
        // the same row lock. Another runner may already have advanced it.
        const [rule] = await tx
          .select()
          .from(recurringRules)
          .where(
            and(
              eq(recurringRules.id, candidate.id),
              eq(recurringRules.userId, candidate.userId),
              lte(recurringRules.nextDue, now),
            ),
          )
          .for('update');
        if (!rule) return;
        let cursor = rule.nextDue;
        let delta = 0;
        let count = 0;
        while (cursor <= now && count < MAX_CATCHUP) {
          await tx.insert(transactions).values({
            userId: rule.userId,
            walletId: rule.walletId,
            categoryId: rule.categoryId,
            title: rule.title,
            amountKhr: rule.amountKhr,
            type: rule.type,
            note: rule.note,
            date: cursor,
          });
          delta += signedAmount(rule.type, rule.amountKhr);
          cursor = nextOccurrence(cursor, rule.frequency, rule.anchorDay);
          count++;
        }
        if (count === MAX_CATCHUP && cursor <= now) capped = true;

        if (delta !== 0) {
          await tx
            .update(wallets)
            .set({
              balanceKhr: sql`${wallets.balanceKhr} + ${delta}`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(wallets.id, rule.walletId),
                eq(wallets.userId, rule.userId),
              ),
            );
        }
        await tx
          .update(recurringRules)
          .set({ nextDue: cursor, updatedAt: new Date() })
          .where(eq(recurringRules.id, rule.id));

        posted += count;
        if (count > 0) {
          postedByUser[rule.userId] = (postedByUser[rule.userId] ?? 0) + count;
        }
      });
    }

    return { posted, capped, postedByUser };
  }

  private async assertWalletOwned(userId: string, walletId: string) {
    const [row] = await this.db
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.id, walletId), eq(wallets.userId, userId)));
    if (!row) throw new BadRequestException('Wallet not found');
  }

  /** Category must be a system category or one the user owns. */
  private async assertCategoryUsable(userId: string, categoryId: string) {
    const [row] = await this.db
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(
          eq(categories.id, categoryId),
          or(isNull(categories.userId), eq(categories.userId, userId)),
        ),
      );
    if (!row) throw new BadRequestException('Category not found');
  }
}
