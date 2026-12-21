import { CommandBus } from '@nestjs/cqrs';
import { INestApplication } from '@nestjs/common';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('ReserveTickets', () => {
  const db = new TestDatabase();
  let commandBus: CommandBus;
  let moduleRef: INestApplication;

  beforeAll(async () => {
    await db.start();
    ({ commandBus, moduleRef } = await createTestApp(db));
  });
  afterAll(async () => {
    await moduleRef?.close();
    await db.stop();
  });
  beforeEach(() => db.reset());

  const reserve = (userId: string, sectorId: string, quantity: number, idempotencyKey: string) =>
    commandBus.execute(new ReserveTicketsCommand(userId, sectorId, quantity, idempotencyKey));

  // Test 1 (plan §11): restricción "nunca se venden más entradas que el stock".
  it('never oversells: 50 concurrent reservations over 10 tickets yield exactly 10', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });

    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => reserve(`user-${i}`, sectorId, 1, `key-${i}`)),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(10);
    expect(rejected).toHaveLength(40);
    expect(rejected.every((r) => r.reason.code === 'SOLD_OUT')).toBe(true);
    expect(await db.available(sectorId)).toBe(0);
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM purchases WHERE status = 'RESERVED'`);
    expect(rows[0].n).toBe(10);
  });

  // Test 2 (plan §11, parte reserva): misma cuenta desde dos dispositivos a la vez.
  it('allows a single active purchase when the same account reserves from two devices at once', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });

    const results = await Promise.allSettled([
      reserve('alice', sectorId, 2, 'device-a'),
      reserve('alice', sectorId, 2, 'device-b'),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe('ACTIVE_PURCHASE_EXISTS');
    // El segundo dispositivo recibe la compra activa para retomarla (contrato con el front, §9).
    expect(rejected[0].reason.activePurchaseId).toBe(ok[0].value.purchaseId);
    expect(await db.available(sectorId)).toBe(8);
  });

  it('returns the same purchase for a repeated Idempotency-Key and reserves stock once', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });

    const first = await reserve('bob', sectorId, 2, 'retry-key');
    const second = await reserve('bob', sectorId, 2, 'retry-key');

    expect(second.purchaseId).toBe(first.purchaseId);
    expect(await db.available(sectorId)).toBe(8);
  });

  it('rejects a reused Idempotency-Key with a different payload without touching stock', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    await reserve('bob', sectorId, 2, 'same-key');

    await expect(reserve('bob', sectorId, 3, 'same-key')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await db.available(sectorId)).toBe(8);
  });

  it('rejects exceeding the per-account limit without touching stock', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10, maxPerAccount: 4 });

    await expect(reserve('carol', sectorId, 5, 'k1')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await db.available(sectorId)).toBe(10);

    // Entradas ya pagas cuentan para el límite.
    const paid = await reserve('carol', sectorId, 3, 'k2');
    await db.pool.query(`UPDATE purchases SET status = 'PAID' WHERE id = $1`, [paid.purchaseId]);
    await expect(reserve('carol', sectorId, 2, 'k3')).rejects.toMatchObject({ code: 'TICKET_LIMIT_EXCEEDED' });
    expect(await db.available(sectorId)).toBe(7);
  });

  it('sets expiresAt from the event reservation TTL', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const result = await reserve('dave', sectorId, 1, 'k1');
    expect(result.expiresAt.toISOString()).toBe('2025-01-01T12:10:00.000Z');
    expect(result.amountCents).toBe(10_000);
  });
});
