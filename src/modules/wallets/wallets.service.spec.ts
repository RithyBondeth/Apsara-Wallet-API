import { wallets } from '../../database/schema';
import { FakeDb } from '../../../test/support/fake-db';
import { FxService } from '../fx/fx.service';
import { WalletsService } from './wallets.service';

describe('WalletsService.summary', () => {
  it('derives USD from authoritative riel and the reported rate, ignoring the stored USD column', async () => {
    const fake = new FakeDb();
    fake.onSelect(wallets, [
      { id: 'a', balanceKhr: 40000, balanceUsd: 999 },
      { id: 'b', balanceKhr: 80000, balanceUsd: 777 },
    ]);
    const fx = { getRates: () => Promise.resolve({ khrPerUsd: 4000 }) };
    const service = new WalletsService(fake.db, fx as FxService);
    const summary = await service.summary('user');
    expect(summary.totalBalanceKhr).toBe(120000);
    expect(summary.totalBalanceUsd).toBe(30);
    expect(summary.khrPerUsd).toBe(4000);
    expect(summary.wallets.map((w) => w.balanceUsd)).toEqual([10, 20]);
  });
});
