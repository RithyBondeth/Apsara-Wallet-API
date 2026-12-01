import {
  Global,
  Injectable,
  Module,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createPool } from './pool';
import * as schema from './schema';
import { DRIZZLE, DrizzleDB, DrizzleTx } from './types/drizzle.type';

export { DRIZZLE };
export type { DrizzleDB, DrizzleTx };

@Injectable()
class DatabaseConnection implements OnApplicationShutdown {
  readonly pool: ReturnType<typeof createPool>;

  constructor(config: ConfigService) {
    this.pool = createPool(config.getOrThrow<string>('DATABASE_URL'));
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    DatabaseConnection,
    {
      provide: DRIZZLE,
      inject: [DatabaseConnection],
      useFactory: (connection: DatabaseConnection): DrizzleDB => {
        return drizzle(connection.pool, { schema, casing: 'snake_case' });
      },
    },
  ],
  exports: [DRIZZLE],
})
export class DatabaseModule {}
