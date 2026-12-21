import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { createPool, migrate } from '../../src/shared/db/database';

/** Postgres real por archivo de test: la atomicidad se prueba contra el motor de verdad. */
export class TestDatabase {
  private container!: StartedPostgreSqlContainer;
  pool!: Pool;

  async start(): Promise<void> {
    this.container = await new PostgreSqlContainer('postgres:16-alpine').start();
    this.pool = createPool(this.container.getConnectionUri(), 60);
    await migrate(this.pool);
  }

  async reset(): Promise<void> {
    await this.pool.query(
      'TRUNCATE outbox, payment_inbox, payments, purchases, sectors, events RESTART IDENTITY CASCADE',
    );
  }

  async stop(): Promise<void> {
    // La app de Nest cierra el pool en su shutdown; no cerrarlo dos veces.
    if (this.pool && !this.pool.ended) await this.pool.end();
    await this.container?.stop();
  }

  async seedEvent(opts: { capacity: number; priceCents?: number; maxPerAccount?: number }) {
    const { rows: [event] } = await this.pool.query(
      `INSERT INTO events (name, max_tickets_per_account) VALUES ('Recital', $1) RETURNING id`,
      [opts.maxPerAccount ?? 4],
    );
    const { rows: [sector] } = await this.pool.query(
      `INSERT INTO sectors (event_id, name, price_cents, capacity, available)
       VALUES ($1, 'Campo', $2, $3, $3) RETURNING id`,
      [event.id, opts.priceCents ?? 10_000, opts.capacity],
    );
    return { eventId: event.id as string, sectorId: sector.id as string };
  }

  async available(sectorId: string): Promise<number> {
    const { rows } = await this.pool.query('SELECT available FROM sectors WHERE id = $1', [sectorId]);
    return rows[0].available;
  }

  async purchase(id: string) {
    const { rows } = await this.pool.query('SELECT * FROM purchases WHERE id = $1', [id]);
    return rows[0];
  }

  async outbox() {
    const { rows } = await this.pool.query('SELECT * FROM outbox ORDER BY id');
    return rows;
  }
}
