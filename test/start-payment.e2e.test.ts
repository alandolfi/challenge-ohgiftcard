import { CommandBus } from '@nestjs/cqrs';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { StartPaymentCommand } from '../src/checkout/application/commands/start-payment/start-payment.command';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('StartPayment', () => {
  const db = new TestDatabase();
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let commandBus: CommandBus;

  beforeAll(async () => {
    await db.start();
    app = await createTestApp(db);
    commandBus = app.commandBus;
  });
  afterAll(async () => {
    await app?.moduleRef.close();
    await db.stop();
  });
  beforeEach(async () => {
    await db.reset();
    app.gateway.reset();
    app.alerts.clear();
  });

  const reserve = (userId: string, sectorId: string, quantity: number, key: string) =>
    commandBus.execute(new ReserveTicketsCommand(userId, sectorId, quantity, key));
  const startPayment = (userId: string, purchaseId: string) =>
    commandBus.execute(new StartPaymentCommand(userId, purchaseId));

  // Test 2 (plan §11, parte inicio de pago): dos dispositivos inician el pago a la vez.
  it('creates a single gateway payment when two devices start the payment concurrently', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10, priceCents: 10_000 });
    const { purchaseId } = await reserve('alice', sectorId, 2, 'device-a');
    app.gateway.createDelayMs = 50; // ensancha la ventana de carrera

    const results = await Promise.allSettled([startPayment('alice', purchaseId), startPayment('alice', purchaseId)]);
    app.gateway.createDelayMs = 0;

    const ok = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(rejected.every((r) => r.reason.code === 'PAYMENT_IN_PROGRESS')).toBe(true);
    expect(new Set(ok.map((r) => r.value.paymentId)).size).toBe(1);

    // El dispositivo que perdió retoma el MISMO pago.
    const again = await startPayment('alice', purchaseId);
    expect(again.paymentId).toBe(ok[0].value.paymentId);
    expect(again.checkoutUrl).toBe(ok[0].value.checkoutUrl);

    expect(app.gateway.createCalls).toBe(1);
    // Monto calculado por el servidor, referencia = compra.
    expect(app.gateway.payment(again.paymentId)).toMatchObject({ amountCents: 20_000, reference: purchaseId });
    const payments = await db.payments(purchaseId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ payment_id: again.paymentId, status: 'CREATED', amount_cents: 20_000 });
    const purchase = await db.purchase(purchaseId);
    expect(purchase.status).toBe('PAYMENT_PENDING');
    // Tope total de retención: created_at + max_hold_minutes (15).
    expect(purchase.expires_at.toISOString()).toBe('2025-01-01T12:15:00.000Z');
    expect(again.expiresAt.toISOString()).toBe('2025-01-01T12:15:00.000Z');
    expect(await db.available(sectorId)).toBe(8);
    expect(await db.outbox()).toEqual([]);
  });

  it('rejects starting the payment of another account purchase without side effects', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1, 'k-alice');

    await expect(startPayment('mallory', purchaseId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await db.purchase(purchaseId)).status).toBe('RESERVED');
    expect(app.gateway.createCalls).toBe(0);
    expect(await db.payments()).toEqual([]);
  });

  it('rejects starting the payment of an expired reservation without side effects', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1, 'k-alice');
    app.clock.advanceMinutes(11);

    await expect(startPayment('alice', purchaseId)).rejects.toMatchObject({ code: 'PURCHASE_EXPIRED' });
    expect((await db.purchase(purchaseId)).status).toBe('RESERVED');
    expect(app.gateway.createCalls).toBe(0);
    expect(await db.payments()).toEqual([]);
  });

  // S22: un timeout no prueba que el pago no exista.
  it('stays PAYMENT_PENDING on create timeout and the retry finds the payment by reference instead of creating another', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1, 'k-alice');
    app.gateway.failNextCreate('timeout'); // la pasarela crea el pago pero la respuesta se pierde

    await expect(startPayment('alice', purchaseId)).rejects.toMatchObject({ code: 'PAYMENT_GATEWAY_UNAVAILABLE' });
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(await db.payments()).toEqual([]);
    const [lost] = app.gateway.paymentsFor(purchaseId);
    expect(lost).toBeDefined();

    const retry = await startPayment('alice', purchaseId);
    expect(retry.paymentId).toBe(lost.paymentId);
    expect(retry.checkoutUrl).toBe(lost.checkoutUrl);
    expect(app.gateway.createCalls).toBe(1);
    expect(app.gateway.paymentsFor(purchaseId)).toHaveLength(1);
    const payments = await db.payments(purchaseId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ payment_id: lost.paymentId, status: 'CREATED' });
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
  });

  it('creates a new payment on retry when the gateway failed before creating it', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1, 'k-alice');
    app.gateway.failNextCreate('error');

    await expect(startPayment('alice', purchaseId)).rejects.toMatchObject({ code: 'PAYMENT_GATEWAY_UNAVAILABLE' });
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(app.gateway.paymentsFor(purchaseId)).toHaveLength(0);

    const retry = await startPayment('alice', purchaseId);
    expect(app.gateway.paymentsFor(purchaseId)).toHaveLength(1);
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[retry.paymentId, 'CREATED']]);
  });
});
