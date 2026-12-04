import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, eq, inArray, max, ne, or } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB, DrizzleTx } from '../../database/database.module';
import {
  recurringRules,
  transactions,
  transfers,
  wallets,
} from '../../database/schema';
import { CreateWalletDto, UpdateWalletDto } from './dto/wallet.dto';
import { FxService } from '../fx/fx.service';

@Injectable()
export class WalletsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly fx: FxService,
  ) {}

  list(userId: string) {
    return (
      this.db
        .select()
        .from(wallets)
        .where(eq(wallets.userId, userId))
        // Manual order first; createdAt breaks ties (and orders legacy rows,
        // which all default to position 0).
        .orderBy(asc(wallets.position), asc(wallets.createdAt))
    );
  }

  async summary(userId: string) {
    const rows = await this.list(userId);
    const { khrPerUsd } = await this.fx.getRates();
    const totalBalanceKhr = rows.reduce((sum, w) => sum + w.balanceKhr, 0);
    return {
      totalBalanceKhr,
      totalBalanceUsd: totalBalanceKhr / khrPerUsd,
      khrPerUsd,
      wallets: rows.map((w) => ({
        ...w,
        balanceUsd: w.balanceKhr / khrPerUsd,
      })),
    };
  }

  async findOne(userId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(wallets)
      .where(and(eq(wallets.id, id), eq(wallets.userId, userId)));
    if (!row) throw new NotFoundException('Wallet not found');
    return row;
  }

  async create(userId: string, dto: CreateWalletDto) {
    return this.db.transaction(async (tx) => {
      if (dto.isPrimary) await this.clearPrimary(tx, userId);
      // Append: one past the user's current highest position.
      const [{ maxPos }] = await tx
        .select({ maxPos: max(wallets.position) })
        .from(wallets)
        .where(eq(wallets.userId, userId));
      const [row] = await tx
        .insert(wallets)
        .values({ ...dto, userId, position: (maxPos ?? -1) + 1 })
        .returning();
      return row;
    });
  }

  /**
   * Persist a manual wallet order: [ids] is the full ordered list of the user's
   * wallet ids; each wallet's position becomes its index. Rejects if any id
   * isn't the user's (so a stray/foreign id can't shuffle another account).
   */
  async reorder(userId: string, ids: string[]) {
    const owned = await this.db
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.userId, userId), inArray(wallets.id, ids)));
    if (owned.length !== ids.length) {
      throw new BadRequestException('Reorder list must be your own wallets');
    }
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < ids.length; i++) {
        await tx
          .update(wallets)
          .set({ position: i, updatedAt: new Date() })
          .where(and(eq(wallets.id, ids[i]), eq(wallets.userId, userId)));
      }
    });
    return this.list(userId);
  }

  async update(userId: string, id: string, dto: UpdateWalletDto) {
    await this.findOne(userId, id);
    return this.db.transaction(async (tx) => {
      if (dto.isPrimary) await this.clearPrimary(tx, userId, id);
      const [row] = await tx
        .update(wallets)
        .set({ ...dto, updatedAt: new Date() })
        .where(eq(wallets.id, id))
        .returning();
      return row;
    });
  }

  async remove(userId: string, id: string) {
    await this.findOne(userId, id);
    // FK on transactions is onDelete: 'restrict'. Rather than let Postgres throw
    // a raw 500, check first and surface a friendly 409 the client can explain.
    const [{ value: txCount }] = await this.db
      .select({ value: count() })
      .from(transactions)
      .where(eq(transactions.walletId, id));
    if (txCount > 0) {
      throw new ConflictException(
        'This wallet still has transactions. Move or delete them first.',
      );
    }
    // recurring_rules.wallet_id is also onDelete: 'restrict'.
    const [{ value: ruleCount }] = await this.db
      .select({ value: count() })
      .from(recurringRules)
      .where(eq(recurringRules.walletId, id));
    if (ruleCount > 0) {
      throw new ConflictException(
        'This wallet is used by a recurring rule. Change or delete it first.',
      );
    }
    const [transfer] = await this.db
      .select({ id: transfers.id })
      .from(transfers)
      .where(or(eq(transfers.fromWalletId, id), eq(transfers.toWalletId, id)))
      .limit(1);
    if (transfer) {
      throw new ConflictException(
        'This wallet has transfer history and cannot be deleted',
      );
    }
    try {
      await this.db
        .delete(wallets)
        .where(and(eq(wallets.id, id), eq(wallets.userId, userId)));
    } catch (error) {
      // A ledger write may have committed after the checks above.
      if (
        error instanceof Error &&
        (error.cause as { code?: string })?.code === '23503'
      ) {
        throw new ConflictException(
          'This wallet is still linked to ledger records',
        );
      }
      throw error;
    }
    return { success: true };
  }

  private clearPrimary(tx: DrizzleTx, userId: string, exceptId?: string) {
    const where = exceptId
      ? and(eq(wallets.userId, userId), ne(wallets.id, exceptId))
      : eq(wallets.userId, userId);
    return tx.update(wallets).set({ isPrimary: false }).where(where);
  }
}
