import { DatabaseSync, type StatementSync } from 'node:sqlite'

type Bindable = string | number | bigint | Uint8Array | null

function normalizeArg(v: unknown): Bindable {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v
  if (v instanceof Uint8Array) return v
  if (Buffer.isBuffer(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  return String(v)
}

function normalizeParams(args: unknown[]): unknown[] {
  if (
    args.length === 1 &&
    args[0] !== null &&
    typeof args[0] === 'object' &&
    !Array.isArray(args[0]) &&
    !(args[0] instanceof Uint8Array)
  ) {
    const obj = args[0] as Record<string, unknown>
    const out: Record<string, Bindable> = {}
    for (const [k, v] of Object.entries(obj)) {
      out[k] = normalizeArg(v)
    }
    return [out]
  }
  return args.map(normalizeArg)
}

class StatementWrapper {
  private pluckMode = false
  constructor(private readonly stmt: StatementSync) {}

  pluck(toggle = true): this {
    this.pluckMode = toggle
    return this
  }

  run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    const params = normalizeParams(args)
    const res = this.stmt.run(...(params as never[]))
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: res.lastInsertRowid ?? 0
    }
  }

  get(...args: unknown[]): unknown {
    const params = normalizeParams(args)
    const row = this.stmt.get(...(params as never[])) as Record<string, unknown> | undefined
    if (!row) return undefined
    if (this.pluckMode) {
      const firstKey = Object.keys(row)[0]
      return firstKey !== undefined ? row[firstKey] : undefined
    }
    return { ...row }
  }

  all(...args: unknown[]): unknown[] {
    const params = normalizeParams(args)
    const rows = this.stmt.all(...(params as never[])) as Record<string, unknown>[]
    if (this.pluckMode) {
      return rows.map((row) => {
        const firstKey = Object.keys(row)[0]
        return firstKey !== undefined ? row[firstKey] : undefined
      })
    }
    return rows.map((r) => ({ ...r }))
  }
}

export default class BetterSqlite3Shim {
  private readonly db: DatabaseSync
  private txDepth = 0

  constructor(filename: string, options?: { readonly?: boolean }) {
    this.db = new DatabaseSync(filename, {
      readOnly: Boolean(options?.readonly)
    })
  }

  prepare(sql: string): StatementWrapper {
    return new StatementWrapper(this.db.prepare(sql))
  }

  exec(sql: string): this {
    this.db.exec(sql)
    return this
  }

  pragma(source: string, options?: { simple?: boolean }): unknown {
    const stmt = this.db.prepare(`PRAGMA ${source}`)
    const rows = stmt.all() as Record<string, unknown>[]
    if (options?.simple) {
      const first = rows[0]
      if (!first) return undefined
      const key = Object.keys(first)[0]
      return key !== undefined ? first[key] : undefined
    }
    return rows.map((r) => ({ ...r }))
  }

  transaction<F extends (...args: unknown[]) => unknown>(fn: F): F {
    const wrapped = (...args: unknown[]) => {
      const depth = this.txDepth++
      const sp = `sp_${depth}`
      if (depth === 0) {
        this.db.exec('BEGIN')
      } else {
        this.db.exec(`SAVEPOINT ${sp}`)
      }
      try {
        const result = fn(...args)
        if (depth === 0) {
          this.db.exec('COMMIT')
        } else {
          this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        }
        return result
      } catch (err) {
        try {
          if (depth === 0) {
            this.db.exec('ROLLBACK')
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
            this.db.exec(`RELEASE SAVEPOINT ${sp}`)
          }
        } catch {
          // ignore rollback error
        }
        throw err
      } finally {
        this.txDepth--
      }
    }
    return wrapped as F
  }

  close(): void {
    this.db.close()
  }
}
