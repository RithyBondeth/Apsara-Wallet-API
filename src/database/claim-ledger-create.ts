import { ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { DrizzleTx } from './database.module';
import { ledgerCreateRequests } from './schema';

/** Claims a save in the same database transaction as its ledger changes. */
export async function claimLedgerCreate(
  tx: DrizzleTx,
  userId: string,
  operation: 'transaction' | 'transfer',
  requestId: string,
  values: Record<string, unknown>,
) {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(values))
    .digest('hex');
  const [claimed] = await tx
    .insert(ledgerCreateRequests)
    .values({ userId, operation, requestId, fingerprint })
    .onConflictDoNothing()
    .returning({ recordId: ledgerCreateRequests.recordId });
  if (claimed) return { ...claimed, replay: false };

  const [previous] = await tx
    .select()
    .from(ledgerCreateRequests)
    .where(
      and(
        eq(ledgerCreateRequests.userId, userId),
        eq(ledgerCreateRequests.operation, operation),
        eq(ledgerCreateRequests.requestId, requestId),
      ),
    );
  if (!previous || previous.fingerprint !== fingerprint) {
    throw new ConflictException(
      'This request ID was used for a different save',
    );
  }
  return { recordId: previous.recordId, replay: true };
}
