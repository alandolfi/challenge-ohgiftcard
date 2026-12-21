import { ExpireReservationsCommand } from '../src/checkout/application/commands/expire-reservations/expire-reservations.command';
import { HandlePaymentWebhookCommand } from '../src/checkout/application/commands/handle-payment-webhook/handle-payment-webhook.command';
import { ReconcilePaymentsCommand } from '../src/checkout/application/commands/reconcile-payments/reconcile-payments.command';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { StartPaymentCommand } from '../src/checkout/application/commands/start-payment/start-payment.command';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('ReconcilePayments (reconciliador)', () => {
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
  const reconcile = () => app.commandBus.execute(new ReconcilePaymentsCommand());

  async function pendingPurchase(userId: string, sectorId: string, quantity: number) {
    const { purchaseId } = await reserve(userId, sectorId, quantity);
    const { paymentId } = await startPayment(userId, purchaseId);
    return { purchaseId, paymentId };
  }

  const inboxSummary = async () => (await db.inbox()).map((i) => [i.payment_id, i.payment_status, i.source]);
  const outboxSummary = async () =>
    (await db.outbox()).map((m) => [m.type, m.purchase_id, m.payment_id, m.dedupe_key]);

  // Test 6 (plan §11): el webhook nunca llega.
  it('confirms an approved payment whose webhook never arrives: PAID and exactly one ISSUE_TICKETS', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.gateway.approve(paymentId); // la pasarela aprobó; la notificación se perdió
    app.clock.advanceMinutes(3);

    const first = await reconcile();
    const second = await reconcile(); // idempotente

    expect(first).toEqual({ checked: 1, applied: [purchaseId], failed: [] });
    expect(second).toEqual({ checked: 0, applied: [], failed: [] }); // ya PAID: no se vuelve a consultar
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    expect(await outboxSummary()).toEqual([['ISSUE_TICKETS', purchaseId, paymentId, `issue:${purchaseId}`]]);
    expect(await inboxSummary()).toEqual([[paymentId, 'APPROVED', 'reconciler']]);
    expect(await db.available(sectorId)).toBe(8);
    expect(app.alerts.sent).toEqual([]);
  });

  it('finds by reference a payment whose creation response was lost, records it and confirms it', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1);
    app.gateway.failNextCreate('timeout');
    await expect(startPayment('alice', purchaseId)).rejects.toMatchObject({ code: 'PAYMENT_GATEWAY_UNAVAILABLE' });
    const [lost] = app.gateway.paymentsFor(purchaseId);
    app.gateway.approve(lost.paymentId);

    expect(await reconcile()).toEqual({ checked: 1, applied: [purchaseId], failed: [] });

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[lost.paymentId, 'APPROVED']]);
    expect((await db.outbox()).map((m) => m.type)).toEqual(['ISSUE_TICKETS']);
  });

  it('only queries purchases with a started payment: never RESERVED, expired-without-payment or PAID ones', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    await reserve('reserved', sectorId, 1);
    const neverPaid = await reserve('expired', sectorId, 1);
    const paid = await pendingPurchase('paid', sectorId, 1);
    app.gateway.approve(paid.paymentId);
    await webhook(paid.paymentId);
    app.clock.advanceMinutes(10);
    await expire(); // vencen las dos RESERVED, sin pago iniciado
    expect((await db.purchase(neverPaid.purchaseId)).status).toBe('EXPIRED');
    const lookups = app.gateway.findByReferenceCalls;

    expect(await reconcile()).toEqual({ checked: 0, applied: [], failed: [] });
    expect(app.gateway.findByReferenceCalls).toBe(lookups);
  });

  it('applies a late approved payment of an EXPIRED purchase (re-reserve) and records rejected ones', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const late = await pendingPurchase('alice', sectorId, 2);
    const rejected = await pendingPurchase('bob', sectorId, 1);
    app.clock.advanceMinutes(15);
    await expire();
    expect((await db.purchase(late.purchaseId)).status).toBe('EXPIRED');
    expect(await db.available(sectorId)).toBe(10);
    app.gateway.approve(late.paymentId);
    app.gateway.reject(rejected.paymentId);

    const result = await reconcile();

    expect(result).toEqual({ checked: 2, applied: [late.purchaseId], failed: [] });
    expect((await db.purchase(late.purchaseId)).status).toBe('PAID');
    expect((await db.purchase(rejected.purchaseId)).status).toBe('EXPIRED');
    expect((await db.payments(late.purchaseId)).map((p) => p.status)).toEqual(['APPROVED']);
    expect((await db.payments(rejected.purchaseId)).map((p) => p.status)).toEqual(['REJECTED']);
    expect(await db.available(sectorId)).toBe(8);
    expect((await inboxSummary()).sort()).toEqual(
      [
        [late.paymentId, 'APPROVED', 'reconciler'],
        [rejected.paymentId, 'REJECTED', 'reconciler'],
      ].sort(),
    );
    expect(await outboxSummary()).toEqual([['ISSUE_TICKETS', late.purchaseId, late.paymentId, `issue:${late.purchaseId}`]]);
  });

  it('ignores purchases older than the 24 h window', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.clock.advanceMinutes(15);
    await expire();
    app.clock.advanceMinutes(24 * 60);
    app.gateway.approve(paymentId);
    const lookups = app.gateway.findByReferenceCalls;

    expect(await reconcile()).toEqual({ checked: 0, applied: [], failed: [] });
    expect(app.gateway.findByReferenceCalls).toBe(lookups);
    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect(await db.outbox()).toEqual([]);
  });

  it('reports and skips purchases when the gateway lookup fails, changing nothing', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.approve(paymentId);
    app.gateway.lookupUnavailable = true;

    expect(await reconcile()).toEqual({ checked: 1, applied: [], failed: [purchaseId] });

    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(await db.outbox()).toEqual([]);
    expect(await db.inbox()).toEqual([]);
  });

  // Risk item 4: reconciliador y webhook en paralelo sobre el mismo pago.
  it('reconciler and webhooks running concurrently produce a single transition and one ISSUE_TICKETS', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 3);
    app.gateway.approve(paymentId);

    await Promise.all([reconcile(), webhook(paymentId), reconcile(), webhook(paymentId)]);

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    expect(await outboxSummary()).toEqual([['ISSUE_TICKETS', purchaseId, paymentId, `issue:${purchaseId}`]]);
    const inbox = await db.inbox();
    expect(inbox.map((i) => [i.payment_id, i.payment_status])).toEqual([[paymentId, 'APPROVED']]);
    expect(['webhook', 'reconciler']).toContain(inbox[0].source);
    expect(await db.available(sectorId)).toBe(7);
    expect((await db.available(sectorId)) + (await db.stockHeld(sectorId))).toBe(10);
    expect(app.alerts.sent).toEqual([]);
  });
});
