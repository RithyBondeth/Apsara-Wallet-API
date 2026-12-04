import {
  reportingMonth,
  reportingMonthRange,
} from '../../common/reporting-period';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  isNull,
  lt,
  lte,
  or,
  sql,
  SQL,
} from 'drizzle-orm';
import { isISO8601, isUUID } from 'class-validator';
import { claimLedgerCreate } from '../../database/claim-ledger-create';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB, DrizzleTx } from '../../database/database.module';
import {
  budgets,
  categories,
  transactions,
  wallets,
} from '../../database/schema';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationTemplates } from '../notifications/notification-templates';
import {
  CreateTransactionDto,
  ListTransactionsQuery,
  TransactionType,
  UpdateTransactionDto,
} from './dto/transaction.dto';

/** Signed riel effect of a transaction on its wallet: income adds, expense subtracts. */
function signedAmount(type: string, amountKhr: number): number {
  return type === 'income' ? amountKhr : -amountKhr;
}

@Injectable()
export class TransactionsService {
  private readonly logger = new Logger(TransactionsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly notifications: NotificationsService,
  ) {}

  async listAllCategory(userId: string, query: ListTransactionsQuery) {
    const filters: SQL[] = [eq(transactions.userId, userId)];
    if (query.type) filters.push(eq(transactions.type, query.type));
    if (query.categoryId)
      filters.push(eq(transactions.categoryId, query.categoryId));
    if (query.walletId) filters.push(eq(transactions.walletId, query.walletId));
    if (query.from) filters.push(gte(transactions.date, new Date(query.from)));
    if (query.to) filters.push(lte(transactions.date, new Date(query.to)));

    const ledger = and(...filters);
    if (query.cursor !== undefined) {
      const [date, id, extra] = query.cursor.split('|');
      if (
        extra !== undefined ||
        !isISO8601(date, { strict: true, strictSeparator: true }) ||
        !isUUID(id)
      ) {
        throw new BadRequestException('Invalid transaction cursor');
      }
      filters.push(
        sql`(${transactions.date}, ${transactions.id}) < (${date}::timestamptz, ${id}::uuid)`,
      );
    }

    const page = query.cursor === undefined ? query.page : 1;
    const [rows, counts] = await Promise.all([
      this.db
        .select({
          transaction: getTableColumns(transactions),
          // JS Date truncates Postgres timestamps to milliseconds.
          cursorDate: sql<string>`to_char(${transactions.date} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(transactions)
        .where(and(...filters))
        .orderBy(desc(transactions.date), desc(transactions.id))
        .limit(query.limit + 1)
        .offset((page - 1) * query.limit),
      query.cursor === undefined
        ? this.db.select({ total: count() }).from(transactions).where(ledger)
        : [],
    ]);

    const hasMore = rows.length > query.limit;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const nextCursor =
      hasMore && last ? `${last.cursorDate}|${last.transaction.id}` : null;
    const total = counts[0]?.total;
    return {
      data: rows.map(({ transaction }) => transaction),
      meta: {
        limit: query.limit,
        nextCursor,
        ...(total === undefined
          ? {}
          : { page, total, totalPages: Math.ceil(total / query.limit) }),
      },
    };
  }

  async findOne(userId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, userId)));
    if (!row) throw new NotFoundException('Transaction not found');
    return row;
  }

  async create(userId: string, dto: CreateTransactionDto) {
    const values = {
      userId,
      walletId: dto.walletId,
      categoryId: dto.categoryId,
      title: dto.title,
      amountKhr: dto.amountKhr,
      type: dto.type,
      note: dto.note ?? null,
      date: new Date(dto.date),
    };

    // Insert the transaction and move the wallet balance atomically, so the
    // ledger and the wallet's balanceKhr can never drift apart.
    const { row, created } = await this.db.transaction(async (tx) => {
      const request = dto.requestId
        ? await claimLedgerCreate(
            tx,
            userId,
            'transaction',
            dto.requestId,
            values,
          )
        : undefined;
      if (request?.replay) {
        const [previous] = await tx
          .select()
          .from(transactions)
          .where(
            and(
              eq(transactions.id, request.recordId),
              eq(transactions.userId, userId),
            ),
          );
        if (!previous)
          throw new ConflictException(
            'This transaction was already saved and deleted',
          );
        return { row: previous, created: false };
      }
      await this.assertWalletOwned(userId, dto.walletId, tx);
      await this.assertCategoryUsable(userId, dto.categoryId, tx);
      const [inserted] = await tx
        .insert(transactions)
        .values({ ...values, id: request?.recordId })
        .returning();
      await this.applyToWallet(
        tx,
        userId,
        dto.walletId,
        signedAmount(dto.type, dto.amountKhr),
      );
      return { row: inserted, created: true };
    });

    // After it's committed (so the spend total includes it), alert if this
    // expense just pushed the category over its monthly budget.
    if (created && dto.type === TransactionType.Expense) {
      await this.maybeEmitBudgetAlert(
        userId,
        dto.categoryId,
        dto.amountKhr,
        new Date(dto.date),
      );
    }
    return row;
  }

  /**
   * Emits a budget alert when [amountKhr] pushed the category's spend for its
   * month from under its budget to at/over it — fires once, only on the
   * transaction that crosses. No budget set → nothing happens. Never lets a
   * notification failure break the transaction create.
   */
  private async maybeEmitBudgetAlert(
    userId: string,
    categoryId: string,
    amountKhr: number,
    date: Date,
  ) {
    try {
      const month = reportingMonth(date);
      const { start, end } = reportingMonthRange(month);

      const [budgetRow] = await this.db
        .select({ limitKhr: budgets.limitKhr })
        .from(budgets)
        .where(
          and(
            eq(budgets.userId, userId),
            eq(budgets.month, month),
            eq(budgets.categoryId, categoryId),
          ),
        );
      if (!budgetRow) return;

      const [{ spent }] = await this.db
        .select({
          spent: sql<number>`coalesce(sum(${transactions.amountKhr}), 0)`,
        })
        .from(transactions)
        .where(
          and(
            eq(transactions.userId, userId),
            eq(transactions.categoryId, categoryId),
            eq(transactions.type, 'expense'),
            gte(transactions.date, start),
            lt(transactions.date, end),
          ),
        );

      const total = Number(spent);
      const limit = budgetRow.limitKhr;
      // Only the crossing transaction: now at/over, but was under before it.
      if (total >= limit && total - amountKhr < limit) {
        const [cat] = await this.db
          .select({ name: categories.name })
          .from(categories)
          .where(eq(categories.id, categoryId));
        await this.notifications.emit(
          userId,
          NotificationTemplates.budgetAlert(cat?.name ?? 'category'),
        );
      }
    } catch (err) {
      this.logger.error('Failed to emit budget alert', err as Error);
    }
  }

  async update(userId: string, id: string, dto: UpdateTransactionDto) {
    if (dto.walletId) await this.assertWalletOwned(userId, dto.walletId);
    if (dto.categoryId) await this.assertCategoryUsable(userId, dto.categoryId);

    return this.db.transaction(async (tx) => {
      const existing = await this.lockTransaction(tx, userId, id);
      // Every multi-wallet operation locks in UUID order to avoid opposing
      // edits/transfers deadlocking as they reverse and apply their effects.
      await tx
        .select({ id: wallets.id })
        .from(wallets)
        .where(
          and(
            eq(wallets.userId, userId),
            or(
              eq(wallets.id, existing.walletId),
              eq(wallets.id, dto.walletId ?? existing.walletId),
            ),
          ),
        )
        .orderBy(asc(wallets.id))
        .for('update');
      const [row] = await tx
        .update(transactions)
        .set({
          ...dto,
          date: dto.date ? new Date(dto.date) : undefined,
          updatedAt: new Date(),
        })
        .where(and(eq(transactions.id, id), eq(transactions.userId, userId)))
        .returning();

      // Reverse the old effect, then apply the new one — handles amount, type
      // and wallet changes (including moving a tx between wallets).
      const oldDelta = signedAmount(existing.type, existing.amountKhr);
      const newDelta = signedAmount(
        dto.type ?? existing.type,
        dto.amountKhr ?? existing.amountKhr,
      );
      await this.applyToWallet(tx, userId, existing.walletId, -oldDelta);
      await this.applyToWallet(
        tx,
        userId,
        dto.walletId ?? existing.walletId,
        newDelta,
      );
      return row;
    });
  }

  async remove(userId: string, id: string) {
    return this.db.transaction(async (tx) => {
      const existing = await this.lockTransaction(tx, userId, id);
      await tx
        .delete(transactions)
        .where(and(eq(transactions.id, id), eq(transactions.userId, userId)));
      // Reverse this transaction's effect on the wallet balance.
      await this.applyToWallet(
        tx,
        userId,
        existing.walletId,
        -signedAmount(existing.type, existing.amountKhr),
      );
      return { success: true };
    });
  }

  private async lockTransaction(tx: DrizzleTx, userId: string, id: string) {
    const [row] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, userId)))
      .for('update');
    if (!row) throw new NotFoundException('Transaction not found');
    return row;
  }

  /** Adds [delta] riel to a wallet's balance (delta may be negative). */
  private async applyToWallet(
    tx: DrizzleTx,
    userId: string,
    walletId: string,
    delta: number,
  ) {
    if (delta === 0) return;
    await tx
      .update(wallets)
      .set({
        balanceKhr: sql`${wallets.balanceKhr} + ${delta}`,
        updatedAt: new Date(),
      })
      .where(and(eq(wallets.id, walletId), eq(wallets.userId, userId)));
  }

  private async assertWalletOwned(
    userId: string,
    walletId: string,
    connection: DrizzleDB | DrizzleTx = this.db,
  ) {
    const [row] = await connection
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.id, walletId), eq(wallets.userId, userId)));
    if (!row) throw new BadRequestException('Wallet not found');
  }

  /** Category must be a system category or one the user owns. */
  private async assertCategoryUsable(
    userId: string,
    categoryId: string,
    connection: DrizzleDB | DrizzleTx = this.db,
  ) {
    const [row] = await connection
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
