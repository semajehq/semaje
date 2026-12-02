// Real Postgres (PGlite, in-process WASM) with every migration applied. Gate-test lane: no Docker.
import { PGlite } from '@electric-sql/pglite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Queryable, TxRunner } from '../src/db.ts'
import type { RunDeps, SendFn } from '../src/runs.ts'

const MIGRATIONS = join(import.meta.dirname, '..', '..', '..', 'migrations')

export interface TestDb extends RunDeps {
  pg: PGlite
  sent: { name: string, data: any, options: any }[]
  orgId: string
  userId: string
  adminId: string
  close(): Promise<void>
}

export async function makeDb(): Promise<TestDb> {
  const pg = new PGlite()
  for (const f of readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS, f), 'utf8').replace(/CREATE EXTENSION[^;]*;/gi, '')
    try { await pg.exec(sql) } catch (e: any) { throw new Error(`${f}: ${e.message}`) }
  }
  const q: Queryable = { query: async (text, values) => ({ rows: (await pg.query(text, values as any[])).rows as any[] }) }
  // PGlite is a single connection: serialize transactions so they never interleave.
  let chain: Promise<unknown> = Promise.resolve()
  const tx: TxRunner = (fn) => {
    const run = chain.then(() => pg.transaction(async t => fn({ query: async (text, values) => ({ rows: (await t.query(text, values as any[])).rows as any[] }) })))
    chain = run.catch(() => {})
    return run
  }
  const sent: TestDb['sent'] = []
  const send: SendFn = async (name, data, options) => {
    // Prove the job is written through the caller's transaction (contract: same-tx enqueue).
    if ((options as any)?.db) await (options as any).db.executeSql('SELECT 1', [])
    sent.push({ name, data, options }); return 'job-' + sent.length
  }
  const org = (await q.query(`INSERT INTO orgs (name) VALUES ('Acme') RETURNING id`)).rows[0].id
  const user = (await q.query(`INSERT INTO users (email) VALUES ('member@example.com') RETURNING id`)).rows[0].id
  const admin = (await q.query(`INSERT INTO users (email) VALUES ('admin@example.com') RETURNING id`)).rows[0].id
  await q.query(`INSERT INTO memberships (user_id, org_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '1 day'), ($3,$2,'member', now())`, [admin, org, user])
  return { pg, q, tx, send, sent, orgId: org, userId: user, adminId: admin, close: () => pg.close() }
}
