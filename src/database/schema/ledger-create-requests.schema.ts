import { pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.schema';

export const ledgerCreateRequests = pgTable(
  'ledger_create_requests',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    operation: text().$type<'transaction' | 'transfer'>().notNull(),
    requestId: uuid().notNull(),
    fingerprint: text().notNull(),
    recordId: uuid().notNull().defaultRandom(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.operation, table.requestId] }),
  ],
);
