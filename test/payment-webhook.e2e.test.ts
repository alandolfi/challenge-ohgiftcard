import request from 'supertest';
import { HandlePaymentWebhookCommand } from '../src/checkout/application/commands/handle-payment-webhook/handle-payment-webhook.command';
import { ReserveTicketsCommand } from '../src/checkout/application/commands/reserve-tickets/reserve-tickets.command';
import { StartPaymentCommand } from '../src/checkout/application/commands/start-payment/start-payment.command';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('Payment webhook', () => {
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

  const reserve = (userId: string, sectorId: string, quantity: number, key: string) =>
    app.commandBus.execute(new ReserveTicketsCommand(userId, sectorId, quantity, key));
  const startPayment = (userId: string, purchaseId: string) =>
    app.commandBus.execute(new StartPaymentCommand(userId, purchaseId));
  const webhook = (paymentId: string) => app.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));
  const postWebhook = (body: object, signature?: string) => {
    const raw = JSON.stringify(body);
    const req = request(app.http).post('/webhooks/payments').set('content-type', 'application/json');
    if (signature !== undefined) req.set('x-signature', signature);
    return req.send(raw);
  };
  const signedWebhook = (body: object) => postWebhook(body, app.sign(JSON.stringify(body)));

  /** Compra en PAYMENT_PENDING con su pago creado en la pasarela. */
  async function pendingPurchase(userId: string, sectorId: string, quantity: number, key = `key-${userId}`) {
    const { purchaseId } = await reserve(userId, sectorId, quantity, key);
    const { paymentId } = await startPayment(userId, purchaseId);
    return { purchaseId, paymentId };
  }

  const outboxSummary = async () =>
    (await db.outbox()).map((m) => ({ type: m.type, purchase_id: m.purchase_id, payment_id: m.payment_id, dedupe_key: m.dedupe_key }));

  // Test 3 (plan §11): webhook duplicado / concurrente.
  it('applies duplicate and concurrent webhooks exactly once: one transition, one ISSUE_TICKETS', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.gateway.approve(paymentId);

    const concurrent = await Promise.all(Array.from({ length: 5 }, () => signedWebhook({ paymentId, status: 'APPROVED' })));
    const late = await signedWebhook({ paymentId, status: 'APPROVED' });

    expect([...concurrent, late].map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'APPROVED']]);
    expect(await outboxSummary()).toEqual([
      { type: 'ISSUE_TICKETS', purchase_id: purchaseId, payment_id: paymentId, dedupe_key: `issue:${purchaseId}` },
    ]);
    expect((await db.inbox()).map((i) => [i.payment_id, i.payment_status, i.source])).toEqual([[paymentId, 'APPROVED', 'webhook']]);
    expect(await db.available(sectorId)).toBe(8);
    expect(app.alerts.sent).toEqual([]);
  });

  it('rejects an invalid signature with 401 and an alert, without re-fetching or changing state', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.approve(paymentId);
    const getsBefore = app.gateway.getCalls;

    const forged = await postWebhook({ paymentId, status: 'APPROVED' }, 'deadbeef'.repeat(8));
    const tampered = await postWebhook({ paymentId, status: 'APPROVED' }, app.sign(JSON.stringify({ paymentId: 'other' })));
    const missing = await postWebhook({ paymentId, status: 'APPROVED' });

    expect([forged.status, tampered.status, missing.status]).toEqual([401, 401, 401]);
    expect(app.gateway.getCalls).toBe(getsBefore);
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['CREATED']);
    expect(await db.outbox()).toEqual([]);
    expect(await db.inbox()).toEqual([]);
    expect(app.alerts.sent).toHaveLength(3);
    expect(app.alerts.sent.every((a) => a.code === 'WEBHOOK_INVALID_SIGNATURE' && a.severity === 'warning')).toBe(true);
  });

  it('answers 5xx when the gateway cannot be re-queried, so the gateway retries; no state change', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.approve(paymentId);
    app.gateway.unavailable = true;

    const res = await signedWebhook({ paymentId, status: 'APPROVED' });
    app.gateway.unavailable = false;

    expect(res.status).toBe(503);
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(await db.outbox()).toEqual([]);
    expect(await db.inbox()).toEqual([]);
  });

  it('never trusts the payload: a signed APPROVED webhook for a still-pending payment changes nothing', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);

    const res = await signedWebhook({ paymentId, status: 'APPROVED', amountCents: 10_000 });

    expect(res.status).toBe(200);
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['CREATED']);
    expect(await db.outbox()).toEqual([]);
  });

  // Test 4 (plan §11): monto pagado distinto.
  it('refunds a payment whose amount differs, alerts once, and never marks the purchase PAID', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10, priceCents: 10_000 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    app.gateway.approve(paymentId, { amountCents: 100 });

    await webhook(paymentId);
    await webhook(paymentId); // duplicado: no repite reembolso ni alerta

    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status])).toEqual([[paymentId, 'REFUND_PENDING']]);
    expect(await outboxSummary()).toEqual([
      { type: 'REFUND_PAYMENT', purchase_id: purchaseId, payment_id: paymentId, dedupe_key: `refund:${paymentId}` },
    ]);
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'critical', code: 'PAYMENT_MISMATCH', purchaseId, paymentId }),
    ]);
    expect(await db.available(sectorId)).toBe(8);
  });

  // Test 5 (plan §11): pago tardío sobre compra vencida, con stock.
  it('re-reserves a late payment on an EXPIRED purchase when stock and limit allow', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    await db.expirePurchase(purchaseId); // simula al expirador (T5)
    expect(await db.available(sectorId)).toBe(10);
    app.gateway.approve(paymentId);

    await webhook(paymentId);

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['APPROVED']);
    expect(await db.available(sectorId)).toBe(8);
    expect(await outboxSummary()).toEqual([
      { type: 'ISSUE_TICKETS', purchase_id: purchaseId, payment_id: paymentId, dedupe_key: `issue:${purchaseId}` },
    ]);
    expect(app.alerts.sent).toEqual([]);
  });

  // Test 5 (plan §11): pago tardío sobre compra vencida, sin stock.
  it('refunds a late payment on an EXPIRED purchase when the stock is gone', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 2 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 2);
    await db.expirePurchase(purchaseId);
    await reserve('bob', sectorId, 2, 'key-bob'); // otra persona se lleva el stock liberado
    app.gateway.approve(paymentId);

    await webhook(paymentId);

    expect((await db.purchase(purchaseId)).status).toBe('EXPIRED');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['REFUND_PENDING']);
    expect(await db.available(sectorId)).toBe(0);
    expect(await outboxSummary()).toEqual([
      { type: 'REFUND_PAYMENT', purchase_id: purchaseId, payment_id: paymentId, dedupe_key: `refund:${paymentId}` },
    ]);
  });

  // Test 7 (plan §11): evasión del límite por pago tardío.
  it('refunds a late payment that would let the account exceed the per-event limit', async () => {
    const { eventId, sectorId } = await db.seedEvent({ capacity: 10, maxPerAccount: 4 });
    const a = await pendingPurchase('alice', sectorId, 3, 'key-a');
    await db.expirePurchase(a.purchaseId);
    const b = await pendingPurchase('alice', sectorId, 3, 'key-b');
    app.gateway.approve(b.paymentId);
    await webhook(b.paymentId);
    app.gateway.approve(a.paymentId);

    await webhook(a.paymentId);

    expect((await db.purchase(a.purchaseId)).status).toBe('EXPIRED');
    expect((await db.purchase(b.purchaseId)).status).toBe('PAID');
    expect((await db.payments(a.purchaseId)).map((p) => p.status)).toEqual(['REFUND_PENDING']);
    expect((await db.payments(b.purchaseId)).map((p) => p.status)).toEqual(['APPROVED']);
    expect(await db.heldTickets('alice', eventId)).toBe(3);
    expect(await db.available(sectorId)).toBe(7);
    expect(await outboxSummary()).toEqual([
      { type: 'ISSUE_TICKETS', purchase_id: b.purchaseId, payment_id: b.paymentId, dedupe_key: `issue:${b.purchaseId}` },
      { type: 'REFUND_PAYMENT', purchase_id: a.purchaseId, payment_id: a.paymentId, dedupe_key: `refund:${a.paymentId}` },
    ]);
  });

  // Test 7, variante concurrente: pago tardío de A en paralelo con una reserva nueva de la misma cuenta.
  it('never lets a late payment and a concurrent new reservation of the same account exceed the limit', async () => {
    const { eventId, sectorId } = await db.seedEvent({ capacity: 20, maxPerAccount: 4 });
    const a = await pendingPurchase('alice', sectorId, 3, 'key-a');
    await db.expirePurchase(a.purchaseId);
    app.gateway.approve(a.paymentId);

    // Peor caso forzado: el test retiene la fila del sector, así ninguna de las dos transacciones
    // puede confirmar antes de que la otra haya llegado a su chequeo de límite (o al lock por cuenta).
    const blocker = await db.pool.connect();
    let late: PromiseSettledResult<unknown>;
    let fresh: PromiseSettledResult<unknown>;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM sectors WHERE id = $1 FOR UPDATE', [sectorId]);
      const racing = Promise.allSettled([webhook(a.paymentId), reserve('alice', sectorId, 3, 'key-c')]);
      // Las dos transacciones quedan esperando un lock (la fila del sector o el lock por cuenta).
      await waitForLockWaiters(2);
      await blocker.query('COMMIT');
      [late, fresh] = await racing;
    } finally {
      blocker.release();
    }

    expect(late.status).toBe('fulfilled');
    const aStatus = (await db.purchase(a.purchaseId)).status;
    const [aPayment] = await db.payments(a.purchaseId);
    expect(await db.heldTickets('alice', eventId)).toBe(3);
    if (fresh.status === 'fulfilled') {
      // Ganó la reserva nueva: el pago tardío se reembolsa y la compra A sigue EXPIRED.
      expect(aStatus).toBe('EXPIRED');
      expect(aPayment.status).toBe('REFUND_PENDING');
      expect((await db.outbox()).map((m) => m.type)).toEqual(['REFUND_PAYMENT']);
    } else {
      // Ganó el pago tardío: la reserva nueva se rechaza sin tocar stock.
      expect((fresh as PromiseRejectedResult).reason.code).toBe('TICKET_LIMIT_EXCEEDED');
      expect(aStatus).toBe('PAID');
      expect(aPayment.status).toBe('APPROVED');
      expect((await db.outbox()).map((m) => m.type)).toEqual(['ISSUE_TICKETS']);
    }
    expect(await db.available(sectorId)).toBe(17);
  });

  async function waitForLockWaiters(n: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const { rows } = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0].n >= n) return;
      if (Date.now() > deadline) throw new Error(`Expected ${n} backends waiting on locks, saw ${rows[0].n}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // S23: pago extra aprobado sobre una compra ya paga.
  it('stores an extra approved payment directly as REFUND_PENDING and leaves the purchase PAID', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    const extra = await app.gateway.createPayment({ amountCents: 10_000, reference: purchaseId, expiresAt: new Date() });
    app.gateway.approve(paymentId);
    await webhook(paymentId);
    app.gateway.approve(extra.paymentId);

    await webhook(extra.paymentId);

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    const statuses = Object.fromEntries((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status]));
    expect(statuses).toEqual({ [paymentId]: 'APPROVED', [extra.paymentId]: 'REFUND_PENDING' });
    expect((await db.outbox()).map((m) => [m.type, m.payment_id])).toEqual([
      ['ISSUE_TICKETS', paymentId],
      ['REFUND_PAYMENT', extra.paymentId],
    ]);
  });

  it('with two different payments approved concurrently, the first approved wins and the other is refunded', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    const extra = await app.gateway.createPayment({ amountCents: 10_000, reference: purchaseId, expiresAt: new Date() });
    app.gateway.approve(paymentId);
    app.gateway.approve(extra.paymentId);

    await Promise.all([webhook(paymentId), webhook(extra.paymentId), webhook(paymentId), webhook(extra.paymentId)]);

    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    const statuses = (await db.payments(purchaseId)).map((p) => p.status).sort();
    expect(statuses).toEqual(['APPROVED', 'REFUND_PENDING']);
    expect((await db.outbox()).map((m) => m.type).sort()).toEqual(['ISSUE_TICKETS', 'REFUND_PAYMENT']);
  });

  it('marks a rejected payment REJECTED without changing the purchase, and a retry creates a new payment', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.reject(paymentId);

    await webhook(paymentId);

    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect((await db.payments(purchaseId)).map((p) => p.status)).toEqual(['REJECTED']);
    expect(await db.outbox()).toEqual([]);

    const retry = await startPayment('alice', purchaseId);
    expect(retry.paymentId).not.toBe(paymentId);
    expect(app.gateway.createCalls).toBe(2);
    const statuses = Object.fromEntries((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status]));
    expect(statuses).toEqual({ [paymentId]: 'REJECTED', [retry.paymentId]: 'CREATED' });
  });

  it('POST /purchases/:id/payment returns the checkout URL to the owner and 404 to anyone else', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await reserve('alice', sectorId, 1, 'key-alice');

    const other = await request(app.http).post(`/purchases/${purchaseId}/payment`).set('x-user-id', 'mallory');
    expect(other.status).toBe(404);
    expect((await db.purchase(purchaseId)).status).toBe('RESERVED');

    const ok = await request(app.http).post(`/purchases/${purchaseId}/payment`).set('x-user-id', 'alice');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ purchaseId, status: 'PAYMENT_PENDING', checkoutUrl: expect.stringContaining('http') });
    expect((await db.payments(purchaseId)).map((p) => p.payment_id)).toEqual([ok.body.paymentId]);
  });
});
