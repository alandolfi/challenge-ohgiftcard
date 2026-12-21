import request from 'supertest';
import { GetPurchaseStatusQuery } from '../src/checkout/application/queries/get-purchase-status/get-purchase-status.query';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('GET /purchases/:id (GetPurchaseStatus query)', () => {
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

  const get = (purchaseId: string, userId?: string) => {
    const req = request(app.http).get(`/purchases/${purchaseId}`);
    if (userId !== undefined) req.set('x-user-id', userId);
    return req;
  };
  const reserveHttp = (userId: string, sectorId: string, quantity: number, key: string) =>
    request(app.http).post('/purchases').set({ 'x-user-id': userId, 'idempotency-key': key }).send({ sectorId, quantity });
  const startPaymentHttp = (userId: string, purchaseId: string) =>
    request(app.http).post(`/purchases/${purchaseId}/payment`).set('x-user-id', userId);
  const signedWebhook = (body: object) => {
    const raw = JSON.stringify(body);
    return request(app.http)
      .post('/webhooks/payments')
      .set('content-type', 'application/json')
      .set('x-signature', app.sign(raw))
      .send(raw);
  };

  it('lets the owner read the status right after each command: RESERVED → PAYMENT_PENDING → PAID', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10, priceCents: 10_000 });

    const reserved = await reserveHttp('alice', sectorId, 2, 'key-alice-1');
    expect(reserved.status).toBe(201);
    const { purchaseId } = reserved.body;

    const afterReserve = await get(purchaseId, 'alice');
    expect(afterReserve.status).toBe(200);
    expect(afterReserve.body).toEqual({
      purchaseId,
      status: 'RESERVED',
      sectorId,
      quantity: 2,
      amountCents: 20_000,
      expiresAt: reserved.body.expiresAt,
      payment: null,
    });

    const started = await startPaymentHttp('alice', purchaseId);
    expect(started.status).toBe(200);
    const afterStart = await get(purchaseId, 'alice');
    expect(afterStart.status).toBe(200);
    expect(afterStart.body).toEqual({
      purchaseId,
      status: 'PAYMENT_PENDING',
      sectorId,
      quantity: 2,
      amountCents: 20_000,
      expiresAt: started.body.expiresAt,
      payment: { paymentId: started.body.paymentId, status: 'CREATED', checkoutUrl: started.body.checkoutUrl },
    });
    expect(afterStart.body.payment.checkoutUrl).toEqual(expect.stringContaining('http'));

    app.gateway.approve(started.body.paymentId);
    expect((await signedWebhook({ paymentId: started.body.paymentId })).status).toBe(200);

    const afterWebhook = await get(purchaseId, 'alice');
    expect(afterWebhook.status).toBe(200);
    expect(afterWebhook.body).toMatchObject({
      purchaseId,
      status: 'PAID',
      payment: { paymentId: started.body.paymentId, status: 'APPROVED', checkoutUrl: started.body.checkoutUrl },
    });
    expect(afterWebhook.body.expiresAt).toBe(afterStart.body.expiresAt);
  });

  it('shows the winning payment, not a later extra one that is being refunded', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = (await reserveHttp('alice', sectorId, 1, 'key-alice-1')).body;
    const { paymentId } = (await startPaymentHttp('alice', purchaseId)).body;
    app.gateway.approve(paymentId);
    await signedWebhook({ paymentId });
    const extra = await app.gateway.createPayment({ amountCents: 10_000, reference: purchaseId, expiresAt: new Date() });
    app.gateway.approve(extra.paymentId);
    await signedWebhook({ paymentId: extra.paymentId });
    expect((await db.payments(purchaseId)).map((p) => p.status).sort()).toEqual(['APPROVED', 'REFUND_PENDING']);

    const res = await get(purchaseId, 'alice');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'PAID', payment: { paymentId, status: 'APPROVED' } });
  });

  it('shows the most recent payment when none won (a retry after a rejected one)', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = (await reserveHttp('alice', sectorId, 1, 'key-alice-1')).body;
    const first = (await startPaymentHttp('alice', purchaseId)).body;
    app.gateway.reject(first.paymentId);
    await signedWebhook({ paymentId: first.paymentId });
    const retry = (await startPaymentHttp('alice', purchaseId)).body;
    expect(retry.paymentId).not.toBe(first.paymentId);

    const res = await get(purchaseId, 'alice');

    expect(res.body).toMatchObject({
      status: 'PAYMENT_PENDING',
      payment: { paymentId: retry.paymentId, status: 'CREATED', checkoutUrl: retry.checkoutUrl },
    });
  });

  it('answers 404 NOT_FOUND to another user, same as an unknown id (no existence leak)', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = (await reserveHttp('alice', sectorId, 1, 'key-alice-1')).body;

    const foreign = await get(purchaseId, 'mallory');
    const unknown = await get('00000000-0000-4000-8000-000000000000', 'alice');

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual({ code: 'NOT_FOUND', message: 'Compra no encontrado' });
    expect(unknown.body).toEqual(foreign.body);
    expect((await db.purchase(purchaseId)).status).toBe('RESERVED');
  });

  it('answers 401 without x-user-id and 400 for a malformed id', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = (await reserveHttp('alice', sectorId, 1, 'key-alice-1')).body;

    expect((await get(purchaseId)).status).toBe(401);
    expect((await get('not-a-uuid', 'alice')).status).toBe(400);
  });

  it('is dispatched through the QueryBus and returns the DTO', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 10 });
    const { purchaseId } = (await reserveHttp('alice', sectorId, 3, 'key-alice-1')).body;

    const dto = await app.queryBus.execute(new GetPurchaseStatusQuery('alice', purchaseId));

    expect(dto).toMatchObject({ purchaseId, status: 'RESERVED', sectorId, quantity: 3, amountCents: 30_000, payment: null });
    expect(dto.expiresAt).toBeInstanceOf(Date);
    await expect(app.queryBus.execute(new GetPurchaseStatusQuery('mallory', purchaseId))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
