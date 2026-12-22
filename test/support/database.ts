import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { createPool, migrate } from 'src/shared/infrastructure/persistence/database';

/** Postgres real por archivo de test: la atomicidad se prueba contra el motor de verdad. */
export class TestDatabase {
  private container!: StartedPostgreSqlContainer;
  pool!: Pool;
  private stopping = false;

  async start(): Promise<void> {
    this.container = await new PostgreSqlContainer('postgres:16-alpine').start();
    this.pool = createPool(this.container.getConnectionUri(), 60);
    // pool.end() resuelve antes de que se cierren los sockets: al apagar el contenedor, Postgres puede
    // cortar alguno. Solo se ignora durante el apagado; en cualquier otro momento el error es real.
    this.pool.on('error', (error) => {
      if (!this.stopping) throw error;
    });
    await migrate(this.pool);
  }

  async reset(): Promise<void> {
    await this.pool.query(
      'TRUNCATE outbox, payment_inbox, payments, purchases, sectors, events RESTART IDENTITY CASCADE',
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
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

  async payments(purchaseId?: string) {
    const { rows } = purchaseId
      ? await this.pool.query('SELECT * FROM payments WHERE purchase_id = $1 ORDER BY created_at, payment_id', [purchaseId])
      : await this.pool.query('SELECT * FROM payments ORDER BY created_at, payment_id');
    return rows;
  }

  async inbox() {
    const { rows } = await this.pool.query('SELECT * FROM payment_inbox ORDER BY received_at');
    return rows;
  }

  /** Simula al expirador (T5): compra vencida y stock devuelto al sector. */
  async expirePurchase(purchaseId: string): Promise<void> {
    await this.pool.query(
      `WITH p AS (UPDATE purchases SET status = 'EXPIRED' WHERE id = $1 RETURNING sector_id, quantity)
       UPDATE sectors s SET available = s.available + p.quantity FROM p WHERE s.id = p.sector_id`,
      [purchaseId],
    );
  }

  /**
   * Entradas que ocupan stock del sector (RESERVED, PAYMENT_PENDING, PAID, ISSUED). Invariante de
   * stock: available + stockHeld = capacity, pase lo que pase en paralelo.
   */
  async stockHeld(sectorId: string): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT coalesce(sum(quantity), 0)::int AS n FROM purchases
        WHERE sector_id = $1 AND status IN ('RESERVED','PAYMENT_PENDING','PAID','ISSUED')`,
      [sectorId],
    );
    return rows[0].n;
  }

  /** Entradas que cuentan para el límite por cuenta (RESERVED, PAYMENT_PENDING, PAID, ISSUED). */
  async heldTickets(userId: string, eventId: string): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT coalesce(sum(quantity), 0)::int AS n FROM purchases
        WHERE user_id = $1 AND event_id = $2 AND status IN ('RESERVED','PAYMENT_PENDING','PAID','ISSUED')`,
      [userId, eventId],
    );
    return rows[0].n;
  }
}
