import {
  pgTable,
  uuid,
  text,
  bigint,
  smallint,
  timestamp,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users.schema';
import { wallets } from './wallets.schema';
import { categories } from './categories.schema';
import { transactionTypeEnum, recurrenceFrequencyEnum } from '../enums/enums';

export const recurringRules = pgTable(
  'recurring_rules',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    walletId: uuid()
      .notNull()
      .references(() => wallets.id, { onDelete: 'restrict' }),
    categoryId: uuid()
      .notNull()
      .references(() => categories.id, { onDelete: 'restrict' }),
    title: text().notNull(),
    amountKhr: bigint({ mode: 'number' }).notNull(),
    type: transactionTypeEnum().notNull(),
    frequency: recurrenceFrequencyEnum().notNull(),
    nextDue: timestamp({ withTimezone: true }).notNull(),
    anchorDay: smallint().notNull(),
    note: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('recurring_next_due_idx').on(t.nextDue),
    index('recurring_user_idx').on(t.userId),
    check('recurring_anchor_day_check', sql`${t.anchorDay} between 1 and 31`),
  ],
);

export type RecurringRule = typeof recurringRules.$inferSelect;
export type NewRecurringRule = typeof recurringRules.$inferInsert;
