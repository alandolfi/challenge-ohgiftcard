import { Pool, PoolClient } from 'pg';

/** Pool (fuera de transacción) o el client de una transacción en curso. */
export type Queryable = Pool | PoolClient;
