// @semaje/db — shared Postgres pool factory. Infrastructure glue only;
// business queries live inside each service.
import pg from 'pg'

let pool: pg.Pool | null = null

/** Milliseconds to wait for a new connection before failing the request (pg's default, 0, waits forever). */
export function connectTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PG_CONNECT_TIMEOUT_MS)
  return Number.isFinite(n) && n >= 100 ? n : 5000
}

/**
 * When Postgres restarts or drops connections, idle pooled clients emit 'error'. Without a listener
 * Node treats that as an uncaught exception and the whole API/worker process exits. The pool already
 * discards the broken client; we only record it. The next query opens a fresh connection.
 */
export function onIdleClientError(error: Error): void {
  process.stderr.write(JSON.stringify({
    ts: new Date().toISOString(), level: 'warn', service: 'semaje', event: 'db.idle_client_error', error: error.message,
  }) + '\n')
}

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL
        || 'postgres://semaje:semaje@localhost:5432/semaje',
      max: Number(process.env.PG_POOL_MAX || 10),
      connectionTimeoutMillis: connectTimeoutMs(),
    })
    pool.on('error', onIdleClientError)
  }
  return pool
}

export async function closePool(): Promise<void> {
  if (pool) { await pool.end(); pool = null }
}

/** Test seam: inject a fake pool (gate tests never hit a real PG). */
export function _setPool(p: unknown): void { pool = p as pg.Pool }
