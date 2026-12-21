import { Global, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { createPool } from 'src/shared/infrastructure/persistence/database';

/** El pool de `pg` se inyecta por su propia clase (`Pool`) como token: sin Symbol ni @Inject. */
@Global()
@Module({
  providers: [
    {
      provide: Pool,
      useFactory: () =>
        createPool(process.env.DATABASE_URL ?? 'postgres://checkout:checkout@localhost:5432/checkout'),
    },
  ],
  exports: [Pool],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    if (!this.pool.ended) await this.pool.end();
  }
}
