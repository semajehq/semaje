// Minimal DB seam so the same code runs on pg.Pool (prod) and PGlite (tests).
import type pg from 'pg'

export interface Queryable {
  query<R = any>(text: string, values?: unknown[]): Promise<{ rows: R[] }>
}

/** Runs fn inside one transaction on one connection. */
export type TxRunner = <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>

export function pgTx(pool: pg.Pool): TxRunner {
  return async (fn) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const out = await fn(client as unknown as Queryable)
      await client.query('COMMIT')
      return out
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }
}

/** Adapter so pg-boss `send(..., { db })` writes through the caller's transaction. */
export function bossDb(q: Queryable) {
  return { executeSql: (text: string, values: unknown[]) => q.query(text, values) }
}
