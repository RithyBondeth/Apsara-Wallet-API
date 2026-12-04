import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import { claimLedgerCreate } from '../../database/claim-ledger-create';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import { transfers, wallets } from '../../database/schema';
import { CreateTransferDto } from './dto/transfer.dto';

@Injectable()
export class TransfersService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** The user's transfers, newest first. Optionally scoped to one wallet. */
  async list(userId: string, walletId?: string) {
    const filter = walletId
      ? and(
          eq(transfers.userId, userId),
          or(
            eq(transfers.fromWalletId, walletId),
            eq(transfers.toWalletId, walletId),
          ),
        )
      : eq(transfers.userId, userId);
    return this.db
      .select()
      .from(transfers)
      .where(filter)
      .orderBy(desc(transfers.date));
  }

  /**
   * Moves [amountKhr] from one of the user's wallets to another, atomically:
   * record the transfer and adjust both balances in a single DB transaction so
   * they can never drift. Transfers are net-zero and stay out of the ledger.
   */
  async create(userId: string, dto: CreateTransferDto) {
    if (dto.fromWalletId === dto.toWalletId) {
      throw new BadRequestException('Cannot transfer to the same wallet');
    }
    const values = {
      userId,
      fromWalletId: dto.fromWalletId,
      toWalletId: dto.toWalletId,
      amountKhr: dto.amountKhr,
      note: dto.note ?? null,
      date: new Date(dto.date),
    };
    return this.db.transaction(async (tx) => {
      const request = dto.requestId
        ? await claimLedgerCreate(tx, userId, 'transfer', dto.requestId, values)
        : undefined;
      if (request?.replay) {
        const [previous] = await tx
          .select()
          .from(transfers)
          .where(
            and(
              eq(transfers.id, request.recordId),
              eq(transfers.userId, userId),
            ),
          );
        if (!previous)
          throw new ConflictException(
            'This transfer was already saved and deleted',
          );
        return previous;
      }
      // Both wallets must belong to the user.
      const owned = await tx
        .select({ id: wallets.id, balanceKhr: wallets.balanceKhr })
        .from(wallets)
        .where(
          and(
            eq(wallets.userId, userId),
            or(
              eq(wallets.id, dto.fromWalletId),
              eq(wallets.id, dto.toWalletId),
            ),
          ),
        )
        .orderBy(asc(wallets.id))
        .for('update');
      if (owned.length !== 2) {
        throw new BadRequestException('Both wallets must be your own');
      }
      // A transfer moves money that exists; never let it drive a wallet negative.
      const from = owned.find((w) => w.id === dto.fromWalletId)!;
      if (from.balanceKhr < dto.amountKhr) {
        throw new BadRequestException('Insufficient balance in source wallet');
      }

      const [row] = await tx
        .insert(transfers)
        .values({ ...values, id: request?.recordId })
        .returning();
      await tx
        .update(wallets)
        .set({
          balanceKhr: sql`${wallets.balanceKhr} - ${dto.amountKhr}`,
          updatedAt: new Date(),
        })
        .where(eq(wallets.id, dto.fromWalletId));
      await tx
        .update(wallets)
        .set({
          balanceKhr: sql`${wallets.balanceKhr} + ${dto.amountKhr}`,
          updatedAt: new Date(),
        })
        .where(eq(wallets.id, dto.toWalletId));
      return row;
    });
  }
}
