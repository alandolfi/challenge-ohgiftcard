import { ExpireReservationsCommand } from '../src/checkout/application/commands/expire-reservations/expire-reservations.command';
import { HandlePaymentWebhookCommand } from '../src/checkout/application/commands/handle-payment-webhook/handle-payment-webhook.command';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { StartPaymentCommand } from '../src/checkout/application/commands/start-payment/start-payment.command';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('ExpireReservations (expirador)', () => {
  const db = new TestDatabase();
  let app: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    await db.start();
    app = await createTestApp(db);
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

  const reserve = (userId: string, sectorId: string, quantity: number, key = `key-${userId}`) =>
    app.commandBus.execute(new ReserveTicketsCommand(userId, sectorId, quantity, key));
  const startPayment = (userId: string, purchaseId: string) =>
    app.commandBus.execute(new StartPaymentCommand(userId, purchaseId));
  const webhook = (paymentId: string) => app.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));
  const expire = () => app.commandBus.execute(new ExpireReservationsCommand());

  /** Compra en PAYMENT_PENDING con su pago creado; expires_at = created_at + 15 min. */
  async function pendingPurchase(userId: string, sectorId: string, quantity: number) {
    const { purchaseId } = await reserve(userId, sectorId, quantity);
    const { paymentId } = await startPayment(userId, purchaseId);
    return { purchaseId, paymentId };
  }

  const inboxSummary = async () => (await db.inbox()).map((i) => [i.payment_id, i.payment_status, i.source]);

  async function expectStockInvariant(sectorId: string, capacity: number) {
    expect((await db.available(sectorId)) + (await db.stockHeld(sectorId))).toBe(capacity);
  }

  it('expires a RESERVED purchase past its TTL and releases its stock once, without asking the gateway', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const old = await reserve('alice', sectorId, 3);
    app.clock.advanceMinutes(6);
    const fresh = await reserve('bob', sectorId, 2);
    app.clock.advanceMinutes(4); // la de alice vence justo ahora (TTL 10), la de bob en 6 min

    const result = await expire();
    const again = await expire();

    expect(result).toEqual({ expired: [old.purchaseId], paid: [], deferred: [] });
    expect(again).toEqual({ expired: [], paid: [], deferred: [] });
    expect((await db.purchase(old.purchaseId)).status).toBe('EXPIRED');
    expect((await db.purchase(fresh.purchaseId)).status).toBe('RESERVED');
    expect(await db.available(sectorId)).toBe(8);
    await expectStockInvariant(sectorId, 10);
    expect(app.gateway.findByReferenceCalls + app.gateway.getCalls).toBe(0);
    expect(await db.payments()).toEqual([]);
    expect(await db.outbox()).toEqual([]);
    expect(app.alerts.sent).toEqual([]);
  });

  it('applies a payment found APPROVED at the gateway instead of expiring: PAID, stock kept, one ISSUE_TICKETS', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.gateway.approve(paymentId); // el webhook nunca llega
    app.clock.advanceMinutes(15);

    const result = await expire();

    expect(result).toEqual({ expired: [], paid: [purchaseId], deferred: [] });
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect(await db.available(sectorId)).toBe(8);
    await expectStockInvariant(sectorId, 10);
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    expect((await db.outbox()).map((m) => [m.type, m.purchase_id, m.payment_id, m.dedupe_key])).toEqual([
      ['ISSUE_TICKETS', purchaseId, paymentId, `issue:${purchaseId}`],
    ]);
    expect(await inboxSummary()).toEqual([[paymentId, 'APPROVED', 'expirer']]);
    expect(app.alerts.sent).toEqual([]);
  });

  it('expires a PAYMENT_PENDING purchase whose payment is still pending at the gateway and releases stock', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.clock.advanceMinutes(14);
    expect(await expire()).toEqual({ expired: [], paid: [], deferred: [] }); // todavía no venció
    expect(app.gateway.findByReferenceCalls).toBe(0);
    app.clock.advanceMinutes(1);

    const result = await expire();

    expect(result).toEqual({ expired: [purchaseId], paid: [], deferred: [] });
    expect(app.gateway.findByReferenceCalls).toBe(1); // consultó la pasarela ANTES de liberar
    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect(await db.available(sectorId)).toBe(10);
    await expectStockInvariant(sectorId, 10);
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'CREATED']]);
    expect(await db.outbox()).toEqual([]);
    expect(await db.inbox()).toEqual([]);
    expect(app.alerts.sent).toEqual([]);
  });

  it('expires a PAYMENT_PENDING purchase with no payment at the gateway (creation failed)', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 4);
    app.gateway.failNextCreate('error');
    await expect(startPayment('alice', purchaseId)).rejects.toMatchObject({ code: 'PAYMENT_GATEWAY_UNAVAILABLE' });
    app.clock.advanceMinutes(15);

    const result = await expire();

    expect(result).toEqual({ expired: [purchaseId], paid: [], deferred: [] });
    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect(await db.available(sectorId)).toBe(10);
    expect(await db.payments()).toEqual([]);
    expect(await db.outbox()).toEqual([]);
  });

  it('records a payment REJECTED at the gateway and expires the purchase', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.reject(paymentId);
    app.clock.advanceMinutes(15);

    expect(await expire()).toEqual({ expired: [purchaseId], paid: [], deferred: [] });

    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['REJECTED']);
    expect(await inboxSummary()).toEqual([[paymentId, 'REJECTED', 'expirer']]);
    expect(await db.available(sectorId)).toBe(10);
    expect(await db.outbox()).toEqual([]);
  });

  it('keeps the stock while the gateway does not answer, and expires anyway after the 5-minute grace', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.clock.advanceMinutes(15);
    app.gateway.lookupUnavailable = true;

    expect(await expire()).toEqual({ expired: [], paid: [], deferred: [purchaseId] });
    app.clock.advanceMinutes(4);
    expect(await expire()).toEqual({ expired: [], paid: [], deferred: [purchaseId] });
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(await db.available(sectorId)).toBe(8);

    app.clock.advanceMinutes(1); // expires_at + 5 min: se termina la gracia
    expect(await expire()).toEqual({ expired: [purchaseId], paid: [], deferred: [] });

    expect(app.gateway.findByReferenceCalls).toBe(3);
    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect(await db.available(sectorId)).toBe(10);
    await expectStockInvariant(sectorId, 10);
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'CREATED']]);
    expect(await db.outbox()).toEqual([]);
    expect(await db.inbox()).toEqual([]);
    expect(app.alerts.sent).toEqual([]);
  });

  it('applies an approved payment when the gateway comes back within the grace', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.clock.advanceMinutes(15);
    app.gateway.lookupUnavailable = true;
    expect(await expire()).toEqual({ expired: [], paid: [], deferred: [purchaseId] });

    app.gateway.lookupUnavailable = false;
    app.gateway.approve(paymentId);
    app.clock.advanceMinutes(2);
    expect(await expire()).toEqual({ expired: [], paid: [purchaseId], deferred: [] });

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect(await db.available(sectorId)).toBe(8);
    expect((await db.outbox()).map((m) => m.type)).toEqual(['ISSUE_TICKETS']);
  });

  // Risk item 4: expirador y webhook en paralelo sobre las mismas compras.
  it('running the expirer and webhooks concurrently never double-applies a payment nor leaks stock', async () => {
    const capacity = 16;
    const { sectorId } = await db.seedEvent({ capacity });
    const purchases = [];
    for (let i = 0; i < 8; i++) purchases.push(await pendingPurchase(`user-${i}`, sectorId, 2));
    app.clock.advanceMinutes(15);

    // La aprobación cae en momentos al azar respecto de la consulta del expirador: según el orden,
    // gana el expirador (aplica el pago), el webhook (PAID antes de expirar) o el expirador expira
    // primero y el webhook entra como pago tardío con re-reserva.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      expire(),
      ...purchases.map(async ({ paymentId }) => {
        await sleep(Math.random() * 40);
        app.gateway.approve(paymentId);
        await Promise.all([webhook(paymentId), webhook(paymentId)]);
      }),
      sleep(20).then(expire),
    ]);
    await expire(); // nada pendiente: no cambia nada

    for (const { purchaseId, paymentId } of purchases) {
      expect((await db.purchase(purchaseId)).status).toBe('PAID');
      expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    }
    const outbox = await db.outbox();
    expect(outbox).toHaveLength(8);
    expect(outbox.every((m) => m.type === 'ISSUE_TICKETS')).toBe(true);
    expect(new Set(outbox.map((m) => m.purchase_id)).size).toBe(8);
    expect(await db.available(sectorId)).toBe(0);
    await expectStockInvariant(sectorId, capacity);
    expect(app.alerts.sent).toEqual([]);
  });

  it('a concurrent expirer and late webhook on a sold-out sector leave the stock consistent and refund the loser', async () => {
    const capacity = 2;
    const { sectorId } = await db.seedEvent({ capacity });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.clock.advanceMinutes(15);
    await expire(); // la pasarela todavía no aprobó: EXPIRED y stock liberado
    const bob = await reserve('bob', sectorId, 2); // otra persona se lleva el stock
    app.gateway.approve(paymentId);

    await Promise.all([webhook(paymentId), expire(), webhook(paymentId)]);

    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect((await db.purchase(bob.purchaseId)).status).toBe('RESERVED');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['REFUND_PENDING']);
    expect((await db.outbox()).map((m) => [m.type, m.payment_id])).toEqual([['REFUND_PAYMENT', paymentId]]);
    expect(await db.available(sectorId)).toBe(0);
    await expectStockInvariant(sectorId, capacity);
  });
});
