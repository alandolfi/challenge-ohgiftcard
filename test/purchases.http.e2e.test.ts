import request from 'supertest';
import { createTestApp } from './support/app';
import { TestDatabase } from './support/database';

describe('POST /purchases', () => {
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
  beforeEach(() => db.reset());

  const post = (body: object, headers: Record<string, string>) =>
    request(app.http).post('/purchases').set(headers).send(body);

  it('creates a reservation (201) and maps sold-out to 409', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 1 });

    const ok = await post({ sectorId, quantity: 1 }, { 'x-user-id': 'u1', 'idempotency-key': 'key-00001' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ status: 'RESERVED', quantity: 1, amountCents: 10_000 });

    const soldOut = await post({ sectorId, quantity: 1 }, { 'x-user-id': 'u2', 'idempotency-key': 'key-00002' });
    expect(soldOut.status).toBe(409);
    expect(soldOut.body).toEqual({ code: 'SOLD_OUT', message: 'No hay stock suficiente en el sector' });
    expect(await db.available(sectorId)).toBe(0);
  });

  it('rejects requests without Idempotency-Key or user, without touching stock', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 5 });

    expect((await post({ sectorId, quantity: 1 }, { 'x-user-id': 'u1' })).status).toBe(400);
    expect((await post({ sectorId, quantity: 1 }, { 'idempotency-key': 'key-00001' })).status).toBe(401);
    expect((await post({ sectorId: 'nope', quantity: 1 }, { 'x-user-id': 'u1', 'idempotency-key': 'key-00001' })).status).toBe(400);
    expect(await db.available(sectorId)).toBe(5);
  });
});
