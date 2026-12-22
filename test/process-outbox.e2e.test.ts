import { IssuanceLookup } from 'src/purchase/domain/TicketIssuer';
import { HandlePaymentWebhookCommand } from 'src/purchase/application/handle-payment-webhook/HandlePaymentWebhookCommand';
import { ProcessOutboxCommand, ProcessOutboxResult } from 'src/purchase/application/process-outbox/ProcessOutboxCommand';
import { ReserveTicketsCommand } from 'src/purchase/application/reserve-tickets/ReserveTicketsCommand';
import { StartPaymentCommand } from 'src/purchase/application/start-payment/StartPaymentCommand';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

/** Defaults de PurchaseJobsConfig (plan §6, S18). */
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const DEADLINE_MS = 6 * 3_600_000;
const LEASE_MS = 120_000;

describe('ProcessOutbox (emisión, reembolsos, alertas)', () => {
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
    app.issuer.reset();
    app.alerts.clear();
  });

  const processOutbox = (batchSize?: number): Promise<ProcessOutboxResult> =>
    app.commandBus.execute(new ProcessOutboxCommand(batchSize));
  const webhook = (paymentId: string) => app.commandBus.execute(new HandlePaymentWebhookCommand(paymentId));

  async function pendingPurchase(userId: string, sectorId: string, quantity: number) {
    const { purchaseId } = await app.commandBus.execute(new ReserveTicketsCommand(userId, sectorId, quantity, `key-${userId}`));
    const { paymentId } = await app.commandBus.execute(new StartPaymentCommand(userId, purchaseId));
    return { purchaseId: purchaseId as string, paymentId: paymentId as string };
  }

  async function paidPurchase(userId: string, sectorId: string, quantity: number) {
    const p = await pendingPurchase(userId, sectorId, quantity);
    app.gateway.approve(p.paymentId);
    expect(await webhook(p.paymentId)).toEqual({ outcome: 'PAID' });
    return p;
  }

  const msg = async (type: string) => (await db.outbox()).find((m) => m.type === type);
  const paymentStatuses = async (purchaseId: string) => (await db.payments(purchaseId)).map((p) => p.status);
  const msUntilNextAttempt = (m: { next_attempt_at: Date }) => m.next_attempt_at.getTime() - app.clock.now().getTime();

  it('issues tickets: PAID → ISSUED and message DONE, with idempotencyKey = purchaseId', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await paidPurchase('alice', sectorId, 2);
    const [message] = await db.outbox();

    const result = await processOutbox();

    expect(result).toEqual({ claimed: [message.id], done: [message.id], retried: [], failed: [], stale: [] });
    expect(app.issuer.requests).toEqual([
      expect.objectContaining({ idempotencyKey: purchaseId, purchaseId, sectorId, quantity: 2 }),
    ]);
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(await paymentStatuses(purchaseId)).toEqual(['APPROVED']);
    expect(await db.outbox()).toEqual([
      expect.objectContaining({ id: message.id, status: 'DONE', attempts: 1, locked_until: null, had_ambiguous_attempt: false }),
    ]);
    expect(await db.available(sectorId)).toBe(8);
    expect(app.alerts.sent).toEqual([]);
    expect(paymentId).toBeDefined();

    // Nada más para procesar: no se vuelve a llamar al servicio QR.
    expect(await processOutbox()).toEqual({ claimed: [], done: [], retried: [], failed: [], stale: [] });
    expect(app.issuer.issueCalls).toBe(1);
  });

  it('retries transient errors (503, 429) with jittered exponential backoff via next_attempt_at, then issues', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await paidPurchase('alice', sectorId, 1);
    app.issuer.respondWith({ status: 503 }, { status: 429 }, { status: 408 });

    expect((await processOutbox()).retried).toHaveLength(1);
    let m = (await msg('ISSUE_TICKETS'))!;
    expect(m).toMatchObject({ status: 'PENDING', attempts: 1, had_ambiguous_attempt: false, locked_until: null });
    expect(m.last_error).toContain('503');
    expect(msUntilNextAttempt(m)).toBeGreaterThanOrEqual(BASE_BACKOFF_MS * 0.8);
    expect(msUntilNextAttempt(m)).toBeLessThanOrEqual(BASE_BACKOFF_MS * 1.2);

    // Todavía no venció el backoff: no se reintenta (sin sleep, por next_attempt_at).
    expect((await processOutbox()).claimed).toEqual([]);
    expect(app.issuer.issueCalls).toBe(1);

    app.clock.advanceMinutes(1);
    await processOutbox();
    m = (await msg('ISSUE_TICKETS'))!;
    expect(m).toMatchObject({ status: 'PENDING', attempts: 2 });
    expect(msUntilNextAttempt(m)).toBeGreaterThanOrEqual(BASE_BACKOFF_MS * 2 * 0.8);
    expect(msUntilNextAttempt(m)).toBeLessThanOrEqual(BASE_BACKOFF_MS * 2 * 1.2);

    app.clock.advanceMinutes(1);
    await processOutbox();
    m = (await msg('ISSUE_TICKETS'))!;
    expect(m).toMatchObject({ status: 'PENDING', attempts: 3 });
    expect(msUntilNextAttempt(m)).toBeGreaterThanOrEqual(BASE_BACKOFF_MS * 4 * 0.8);
    expect(msUntilNextAttempt(m)).toBeLessThanOrEqual(BASE_BACKOFF_MS * 4 * 1.2);

    app.clock.advanceMinutes(1);
    await processOutbox();
    expect(await msg('ISSUE_TICKETS')).toMatchObject({ status: 'DONE', attempts: 4, had_ambiguous_attempt: false });
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(app.issuer.issueCalls).toBe(4);
    expect(app.issuer.lookupCalls).toBe(0);
    expect(app.alerts.sent).toEqual([]);
  });

  it('a permanent 4xx marks the message FAILED with a critical alert; the purchase stays PAID and nothing is refunded', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await paidPurchase('alice', sectorId, 2);
    app.issuer.respondWith({ status: 422 });

    const result = await processOutbox();

    expect(result.failed).toHaveLength(1);
    expect(await db.outbox()).toEqual([
      expect.objectContaining({ type: 'ISSUE_TICKETS', status: 'FAILED', attempts: 1, locked_until: null }),
    ]);
    expect((await msg('ISSUE_TICKETS'))!.last_error).toContain('422');
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect(await paymentStatuses(purchaseId)).toEqual(['APPROVED']);
    expect(await db.available(sectorId)).toBe(8);
    expect(app.gateway.refundCalls).toBe(0);
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'critical', code: 'ISSUANCE_NEEDS_REVIEW', purchaseId, paymentId }),
    ]);

    app.clock.advanceMinutes(60);
    await processOutbox();
    expect(app.issuer.issueCalls).toBe(1);
    expect(app.alerts.sent).toHaveLength(1);
  });

  // Test 8 (plan §11): emisión con timeouts hasta agotar el plazo.
  it('test 8: timeouts until the 6 h deadline and an unconfirmable lookup → no refund, no stock release, needs-review alert', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await paidPurchase('alice', sectorId, 2);
    const created = (await msg('ISSUE_TICKETS'))!.created_at.getTime();
    app.issuer.always('timeout-after-issue'); // el servicio QR emitió, pero la respuesta se perdió
    app.issuer.lookup = IssuanceLookup.UNKNOWN; // y no puede confirmar por clave de idempotencia

    let runs = 0;
    while ((await msg('ISSUE_TICKETS'))!.status === 'PENDING' && runs < 300) {
      const ranAt = app.clock.now().getTime();
      await processOutbox();
      runs++;
      const m = (await msg('ISSUE_TICKETS'))!;
      if (m.status === 'PENDING') {
        expect(ranAt).toBeLessThan(created + DEADLINE_MS);
        expect(msUntilNextAttempt(m)).toBeGreaterThan(0);
        expect(msUntilNextAttempt(m)).toBeLessThanOrEqual(MAX_BACKOFF_MS); // tope de 5 min entre intentos
        expect(m.next_attempt_at.getTime()).toBeLessThanOrEqual(created + DEADLINE_MS);
        expect(m.had_ambiguous_attempt).toBe(true);
      } else {
        expect(ranAt).toBeGreaterThanOrEqual(created + DEADLINE_MS); // se rindió recién al agotar el plazo
      }
      app.clock.advanceMinutes(5);
    }

    const m = (await msg('ISSUE_TICKETS'))!;
    expect(m).toMatchObject({ status: 'FAILED', had_ambiguous_attempt: true, locked_until: null });
    expect(m.attempts).toBe(app.issuer.issueCalls);
    expect(m.attempts).toBeGreaterThan(60); // reintentó durante 6 h, no N veces
    expect(app.issuer.lookupCalls).toBe(1);
    expect((await db.purchase(purchaseId)).status).toBe('PAID');
    expect(await paymentStatuses(purchaseId)).toEqual(['APPROVED']);
    expect(await db.available(sectorId)).toBe(8); // el stock NO se libera
    expect((await db.outbox()).map((o) => o.type)).toEqual(['ISSUE_TICKETS']); // sin REFUND_PAYMENT
    expect(app.gateway.refundCalls).toBe(0);
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'critical', code: 'ISSUANCE_NEEDS_REVIEW', purchaseId, paymentId }),
    ]);
  });

  it('at the deadline, an issuance confirmed by idempotency key ends ISSUED (no refund)', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await paidPurchase('alice', sectorId, 1);
    app.issuer.always('timeout-after-issue');
    await processOutbox();
    app.clock.advanceMinutes(6 * 60);

    await processOutbox();

    expect(await msg('ISSUE_TICKETS')).toMatchObject({ status: 'DONE', attempts: 2, had_ambiguous_attempt: true });
    expect(app.issuer.lookupCalls).toBe(1);
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(await db.available(sectorId)).toBe(9);
    expect(app.alerts.sent).toEqual([]);
  });

  it('at the deadline with non-issuance confirmed: refund + stock released + refund executed → REFUNDED', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await paidPurchase('alice', sectorId, 3);
    app.issuer.always({ status: 503 });
    await processOutbox();
    app.clock.advanceMinutes(6 * 60);

    await processOutbox(); // último intento falla → consulta: no emitida

    expect(app.issuer.lookupCalls).toBe(1);
    expect(await msg('ISSUE_TICKETS')).toMatchObject({ status: 'DONE', attempts: 2, had_ambiguous_attempt: false });
    expect((await db.purchase(purchaseId)).status).toBe('REFUND_PENDING');
    expect(await paymentStatuses(purchaseId)).toEqual(['REFUND_PENDING']);
    expect(await db.available(sectorId)).toBe(10); // stock liberado
    expect(await msg('REFUND_PAYMENT')).toMatchObject({
      status: 'PENDING', purchase_id: purchaseId, payment_id: paymentId, dedupe_key: `refund:${paymentId}`, attempts: 0,
    });
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'ISSUANCE_REFUNDED', purchaseId, paymentId }),
    ]);
    expect(app.gateway.refundCalls).toBe(0);

    await processOutbox();

    expect(app.gateway.refundCalls).toBe(1);
    expect(app.gateway.payment(paymentId)!.status).toBe('REFUNDED');
    expect(await msg('REFUND_PAYMENT')).toMatchObject({ status: 'DONE', attempts: 1 });
    expect(await paymentStatuses(purchaseId)).toEqual(['REFUNDED']);
    expect((await db.purchase(purchaseId)).status).toBe('REFUNDED');
    expect(await db.available(sectorId)).toBe(10);
    expect(app.alerts.sent).toHaveLength(1);
  });

  it('only the winning payment refund moves a REFUND_PENDING purchase to REFUNDED, not an extra payment refund', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId, paymentId } = await paidPurchase('alice', sectorId, 1);
    app.issuer.always({ status: 503 });
    await processOutbox();
    app.clock.advanceMinutes(6 * 60);
    await processOutbox(); // no emitida confirmada → reembolso del ganador encolado
    expect((await db.purchase(purchaseId)).status).toBe('REFUND_PENDING');
    app.gateway.refundUnavailable = true;
    await processOutbox(); // el reembolso del ganador falla y queda para más tarde
    app.gateway.refundUnavailable = false;
    const extra = await app.gateway.createPayment({ amountCents: 10_000, reference: purchaseId, expiresAt: app.clock.now() });
    app.gateway.approve(extra.paymentId);
    expect(await webhook(extra.paymentId)).toEqual({ outcome: 'EXTRA_REFUNDED' });

    await processOutbox(); // solo el del pago extra está vencido

    expect(app.gateway.payment(extra.paymentId)!.status).toBe('REFUNDED');
    expect((await db.payments(purchaseId)).map((p) => [p.payment_id, p.status, p.won]).sort()).toEqual(
      [
        [paymentId, 'REFUND_PENDING', true],
        [extra.paymentId, 'REFUNDED', false],
      ].sort(),
    );
    expect((await db.purchase(purchaseId)).status).toBe('REFUND_PENDING');

    app.clock.advanceMinutes(1);
    await processOutbox();

    expect(await paymentStatuses(purchaseId)).toEqual(['REFUNDED', 'REFUNDED']);
    expect((await db.purchase(purchaseId)).status).toBe('REFUNDED');
    expect((await db.outbox()).map((m) => m.status)).toEqual(['DONE', 'DONE', 'DONE']);
  });

  it('retries a failing refund forever with backoff and alerts REFUND_RETRYING once after 5 attempts', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10, priceCents: 10_000 });
    const { purchaseId, paymentId } = await pendingPurchase('alice', sectorId, 1);
    app.gateway.approve(paymentId, { amountCents: 1 }); // monto distinto → reembolso
    expect(await webhook(paymentId)).toEqual({ outcome: 'MISMATCH_REFUNDED' });
    app.alerts.clear();
    app.gateway.refundUnavailable = true;

    for (let attempt = 1; attempt <= 8; attempt++) {
      await processOutbox();
      const m = (await msg('REFUND_PAYMENT'))!;
      expect(m).toMatchObject({ status: 'PENDING', attempts: attempt });
      expect(msUntilNextAttempt(m)).toBeGreaterThan(0);
      expect(msUntilNextAttempt(m)).toBeLessThanOrEqual(MAX_BACKOFF_MS);
      const retrying = app.alerts.sent.filter((a) => a.code === 'REFUND_RETRYING');
      expect(retrying).toHaveLength(attempt > 5 ? 1 : 0);
      app.clock.advanceMinutes(5);
    }
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'critical', code: 'REFUND_RETRYING', purchaseId, paymentId }),
    ]);
    expect(await paymentStatuses(purchaseId)).toEqual(['REFUND_PENDING']);

    app.gateway.refundUnavailable = false;
    await processOutbox();

    expect(app.gateway.refundCalls).toBe(9);
    expect(await msg('REFUND_PAYMENT')).toMatchObject({ status: 'DONE', attempts: 9 });
    expect(await paymentStatuses(purchaseId)).toEqual(['REFUNDED']);
    // Reembolso de un pago que no ganó: la compra no cambia.
    expect((await db.purchase(purchaseId)).status).toBe('PAYMENT_PENDING');
    expect(app.alerts.sent).toHaveLength(1);
  });

  it('refunds an APPROVED payment whose reference matches no purchase (orphan), once', async () => {
    const orphan = await app.gateway.createPayment({
      amountCents: 5_000, reference: '00000000-0000-4000-8000-000000000000', expiresAt: app.clock.now(),
    });
    const garbage = await app.gateway.createPayment({ amountCents: 700, reference: 'not-a-purchase', expiresAt: app.clock.now() });
    app.gateway.approve(orphan.paymentId);
    app.gateway.approve(garbage.paymentId);

    expect(await webhook(orphan.paymentId)).toEqual({ outcome: 'ORPHAN_REFUNDED' });
    expect(await webhook(garbage.paymentId)).toEqual({ outcome: 'ORPHAN_REFUNDED' });
    expect(await webhook(orphan.paymentId)).toEqual({ outcome: 'ALREADY_APPLIED' }); // duplicado

    expect((await db.payments()).map((p) => [p.payment_id, p.purchase_id, p.status, p.amount_cents]).sort()).toEqual(
      [
        [orphan.paymentId, null, 'REFUND_PENDING', 5_000],
        [garbage.paymentId, null, 'REFUND_PENDING', 700],
      ].sort(),
    );
    expect((await db.outbox()).map((m) => [m.type, m.purchase_id, m.payment_id, m.dedupe_key])).toEqual([
      ['REFUND_PAYMENT', null, orphan.paymentId, `refund:${orphan.paymentId}`],
      ['REFUND_PAYMENT', null, garbage.paymentId, `refund:${garbage.paymentId}`],
    ]);
    expect(app.alerts.sent).toEqual([
      expect.objectContaining({ severity: 'critical', code: 'PAYMENT_MISMATCH', paymentId: orphan.paymentId }),
      expect.objectContaining({ severity: 'critical', code: 'PAYMENT_MISMATCH', paymentId: garbage.paymentId }),
    ]);

    await processOutbox();

    expect(app.gateway.refundCalls).toBe(2);
    expect(app.gateway.payment(orphan.paymentId)!.status).toBe('REFUNDED');
    expect((await db.payments()).map((p) => p.status)).toEqual(['REFUNDED', 'REFUNDED']);
    expect((await db.outbox()).map((m) => m.status)).toEqual(['DONE', 'DONE']);
  });

  it('a non-approved payment with an unknown reference is not recorded nor refunded', async () => {
    const p = await app.gateway.createPayment({ amountCents: 700, reference: 'not-a-purchase', expiresAt: app.clock.now() });
    app.gateway.reject(p.paymentId);

    expect(await webhook(p.paymentId)).toEqual({ outcome: 'UNKNOWN_REFERENCE' });
    expect(await db.payments()).toEqual([]);
    expect(await db.outbox()).toEqual([]);
    expect(app.alerts.sent).toEqual([]);
  });

  it('concurrent workers never process the same message twice', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 20 });
    const purchases = [];
    for (let i = 0; i < 8; i++) purchases.push(await paidPurchase(`user-${i}`, sectorId, 1));
    app.issuer.delayMs = 30;

    const results = await Promise.all([1, 2, 3, 4].map(() => processOutbox(3)));

    const claimed = results.flatMap((r) => r.claimed);
    expect(results.filter((r) => r.claimed.length > 0).length).toBeGreaterThan(1); // de verdad en paralelo
    expect(new Set(claimed).size).toBe(claimed.length); // disjuntos
    expect(app.issuer.issueCalls).toBe(claimed.length);
    // Lo que no se tomó en esta ronda queda para la siguiente, nunca duplicado.
    await processOutbox();
    expect(app.issuer.issueCalls).toBe(8);
    expect(new Set(app.issuer.requests.map((r) => r.idempotencyKey)).size).toBe(8);
    expect((await db.outbox()).map((m) => [m.status, m.attempts])).toEqual(Array(8).fill(['DONE', 1]));
    for (const p of purchases) expect((await db.purchase(p.purchaseId)).status).toBe('ISSUED');
    expect(await db.available(sectorId)).toBe(12);
  });

  it('an expired lease is reclaimed, and the late completion of the first worker does not apply twice', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await paidPurchase('alice', sectorId, 1);
    const hold = app.issuer.holdNext();

    const first = processOutbox();
    await hold.started;
    // Lease vigente: otro worker no lo toma.
    expect((await processOutbox()).claimed).toEqual([]);
    expect(app.issuer.issueCalls).toBe(1);

    app.clock.advanceSeconds(LEASE_MS / 1000 + 1);
    const second = await processOutbox();
    expect(second.done).toHaveLength(1);
    expect(app.issuer.issueCalls).toBe(2);
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');

    hold.release();
    const late = await first;

    expect(late).toEqual({ claimed: second.done, done: [], retried: [], failed: [], stale: second.done });
    expect(await db.outbox()).toEqual([expect.objectContaining({ status: 'DONE', attempts: 1, locked_until: null })]);
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(app.issuer.issuedKeys()).toEqual([purchaseId]); // idempotente del lado del servicio QR
  });

  it('each message gets a fresh lease before its external call: a slow batch never lets another worker refund what it is issuing', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const alice = await paidPurchase('alice', sectorId, 1);
    const bob = await paidPurchase('bob', sectorId, 1);
    app.issuer.always({ status: 503 });
    await processOutbox(); // ambos reintentan
    app.clock.advanceMinutes(6 * 60); // ambos llegan al plazo de emisión
    app.issuer.always('ok');
    const aliceCall = app.issuer.holdNext(); // el servicio QR está lento
    const bobCall = app.issuer.holdNext('ok');

    const first = processOutbox(); // worker A toma [alice, bob] en un batch
    await aliceCall.started;
    app.clock.advanceSeconds(LEASE_MS / 1000 + 1); // el lease del batch vence durante alice
    aliceCall.release();
    await bobCall.started; // A ya está emitiendo bob

    app.issuer.respondWith({ status: 503 });
    const second = await processOutbox(); // worker B

    expect(second.claimed).toEqual([]); // bob tiene lease vigente: B no lo toma ni lo reembolsa
    expect(app.issuer.lookupCalls).toBe(0);
    bobCall.release();
    const late = await first;

    expect(late.done).toHaveLength(2);
    expect(late.stale).toEqual([]);
    expect(app.issuer.issuedKeys().sort()).toEqual([alice.purchaseId, bob.purchaseId].sort());
    expect((await db.purchase(alice.purchaseId)).status).toBe('ISSUED');
    expect((await db.purchase(bob.purchaseId)).status).toBe('ISSUED');
    expect(await paymentStatuses(bob.purchaseId)).toEqual(['APPROVED']);
    expect(await msg('REFUND_PAYMENT')).toBeUndefined();
    expect(await db.available(sectorId)).toBe(8);
    expect(app.alerts.sent).toEqual([]);
  });

  it('at the deadline, a worker that lost the message during a slow call skips the issuance lookup', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await paidPurchase('alice', sectorId, 1);
    app.issuer.always({ status: 503 });
    await processOutbox();
    app.clock.advanceMinutes(6 * 60); // plazo de emisión
    const slowCall = app.issuer.holdNext({ status: 503 });

    const first = processOutbox();
    await slowCall.started;
    app.clock.advanceSeconds(LEASE_MS / 1000 + 1);
    app.issuer.respondWith('ok');
    expect((await processOutbox()).done).toHaveLength(1); // B lo reclama y emite
    slowCall.release();
    const late = await first;

    expect(late.stale).toHaveLength(1);
    expect(app.issuer.lookupCalls).toBe(0); // A no consulta ni decide nada con un lease ajeno
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(await msg('REFUND_PAYMENT')).toBeUndefined();
    expect(app.alerts.sent).toEqual([]);
  });

  it('a late failure of a reclaimed message does not overwrite the completed result', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = await paidPurchase('alice', sectorId, 1);
    const hold = app.issuer.holdNext({ status: 422 });

    const first = processOutbox();
    await hold.started;
    app.clock.advanceSeconds(LEASE_MS / 1000 + 1);
    await processOutbox();
    hold.release();
    const late = await first;

    expect(late.stale).toHaveLength(1);
    expect(late.failed).toEqual([]);
    expect(await msg('ISSUE_TICKETS')).toMatchObject({ status: 'DONE', attempts: 1 });
    expect((await db.purchase(purchaseId)).status).toBe('ISSUED');
    expect(app.alerts.sent).toEqual([]);
  });
});
