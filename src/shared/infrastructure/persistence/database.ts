import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

const logger = new Logger('Database');

export function createPool(connectionString: string, max = 20): Pool {
  const pool = new Pool({ connectionString, max });
  // Sin este listener, un corte de una conexión libre (p. ej. Postgres se reinicia) termina el proceso.
  // El pool ya la descartó: la próxima query abre otra.
  pool.on('error', (error) => logger.error(`Idle connection lost: ${error.message}`));
  return pool;
}

/**
 * Ejecuta `fn` dentro de una transacción usando SIEMPRE el mismo client del pool.
 * (Error clásico con `pg`: hacer BEGIN con un client y las queries con otro.)
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(pool: Pool, dir = join(__dirname, '../../../../migrations')): Promise<void> {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await pool.query(readFileSync(join(dir, file), 'utf8'));
  }
}
