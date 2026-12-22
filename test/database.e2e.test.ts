import { createPool } from 'src/shared/infrastructure/persistence/database';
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

  it('survives Postgres dropping an idle connection', async () => {
    const pid = (await db.pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const admin = createPool(db.pool.options.connectionString!, 1);
    const dropped = new Promise((resolve) => db.pool.once('remove', resolve));

    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await dropped;
    await admin.end();

    expect((await db.pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
  });
});
