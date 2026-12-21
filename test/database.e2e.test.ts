import { TestDatabase } from './support/database';

describe('schema', () => {
  const db = new TestDatabase();
  beforeAll(() => db.start());
  afterAll(() => db.stop());

  it('rejects negative stock at the database level (last line of defense)', async () => {
    const { sectorId } = await db.seedEvent({ capacity: 1 });
    await expect(
      db.pool.query('UPDATE sectors SET available = available - 2 WHERE id = $1', [sectorId]),
    ).rejects.toThrow(/sectors_available_check|check constraint/);
    expect(await db.available(sectorId)).toBe(1);
  });
});
