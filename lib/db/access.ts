import "server-only"
import { query } from "@/lib/db/sql"

/**
 * Executes the query-builder requests sent by the browser client (lib/db/client.ts).
 *
 * Security model (replaces Supabase row-level security):
 *  - only the tables and columns listed in TABLES can be touched;
 *  - every statement is scoped to rows the signed-in user owns;
 *  - ownership columns (id / owner_id / device_id / compartment_id) on writes are checked;
 *  - all values are bound as parameters, never interpolated.
 */

type Scope = "self" | "owner" | "device"

interface TableDef {
  scope: Scope
  columns: string[]
  /** Columns the browser may never write. */
  readOnly?: string[]
  /** Embeddable relations: name -> { table, fk on this table } */
  relations?: Record<string, { table: string; fk: string }>
}

export const TABLES: Record<string, TableDef> = {
  profiles: { scope: "self", columns: ["id", "full_name", "created_at"], readOnly: ["created_at"] },
  devices: {
    scope: "owner",
    columns: ["id", "owner_id", "label", "device_key", "firmware", "is_online", "last_seen_at", "created_at"],
    readOnly: ["id", "created_at"],
  },
  notifications: {
    scope: "owner",
    columns: ["id", "owner_id", "title", "body", "category", "read", "created_at"],
    readOnly: ["id", "created_at"],
  },
  compartments: {
    scope: "device",
    columns: ["id", "device_id", "slot", "medication_name", "dosage_mg", "pill_count", "capacity", "updated_at"],
    readOnly: ["id"],
  },
  schedules: {
    scope: "device",
    columns: ["id", "device_id", "compartment_id", "dispense_time", "days_of_week", "pills_per_dose", "active", "created_at"],
    readOnly: ["id", "created_at"],
    relations: { compartments: { table: "compartments", fk: "compartment_id" } },
  },
  dispense_events: {
    scope: "device",
    columns: ["id", "device_id", "compartment_id", "slot", "status", "triggered_by", "dispensed_at"],
    readOnly: ["id"],
    relations: { compartments: { table: "compartments", fk: "compartment_id" } },
  },
  dispense_commands: {
    scope: "device",
    columns: ["id", "device_id", "slot", "status", "demo", "created_at", "executed_at"],
    readOnly: ["id", "created_at", "executed_at"],
  },
}

export interface DbRequest {
  table: string
  op: "select" | "insert" | "update" | "delete" | "upsert"
  columns?: string
  filters?: { column: string; op: "eq" | "neq" | "in" | "is"; value: unknown }[]
  order?: { column: string; ascending: boolean }[]
  limit?: number
  values?: Record<string, unknown> | Record<string, unknown>[]
  returning?: string
  onConflict?: string
  ignoreDuplicates?: boolean
  single?: "single" | "maybeSingle"
}

export class DbError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message)
  }
}

const q = (ident: string) => `"${ident}"`

function tableDef(name: string) {
  const def = Object.prototype.hasOwnProperty.call(TABLES, name) ? TABLES[name] : undefined
  if (!def) throw new DbError(`Unknown table "${name}"`, 403)
  return def
}

function checkColumn(def: TableDef, col: string, table: string) {
  if (!def.columns.includes(col)) throw new DbError(`Unknown column "${col}" on "${table}"`)
  return col
}

/** Split "a, b, rel(x, y)" on top-level commas. */
function splitTopLevel(spec: string) {
  const out: string[] = []
  let depth = 0
  let cur = ""
  for (const ch of spec) {
    if (ch === "(") depth++
    if (ch === ")") depth--
    if (ch === "," && depth === 0) {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

function buildSelectList(table: string, spec = "*", alias = "t"): string {
  const def = tableDef(table)
  return splitTopLevel(spec)
    .map((item) => {
      if (item === "*") return `${alias}.*`
      const rel = item.match(/^([a-z_]+)\s*\(([^]*)\)$/)
      if (rel) {
        const [, name, inner] = rel
        const r = def.relations?.[name]
        if (!r) throw new DbError(`Unknown relation "${name}" on "${table}"`)
        const rdef = tableDef(r.table)
        const innerCols = splitTopLevel(inner)
        const obj = innerCols.includes("*")
          ? "row_to_json(r)"
          : `json_build_object(${innerCols
              .map((c) => `'${checkColumn(rdef, c, r.table)}', r.${q(c)}`)
              .join(", ")})`
        return `(select ${obj} from ${q(r.table)} r where r.id = ${alias}.${q(r.fk)}) as ${q(name)}`
      }
      return `${alias}.${q(checkColumn(def, item, table))}`
    })
    .join(", ")
}

function buildReturning(table: string, spec?: string) {
  if (!spec) return ""
  const def = tableDef(table)
  const cols = splitTopLevel(spec).map((c) => (c === "*" ? "*" : q(checkColumn(def, c, table))))
  return ` returning ${cols.join(", ")}`
}

class Params {
  values: unknown[] = []
  add(v: unknown) {
    this.values.push(v)
    return `$${this.values.length}`
  }
}

function scopeClause(def: TableDef, uid: string, p: Params, alias = "t") {
  const u = p.add(uid)
  const a = alias ? `${alias}.` : ""
  switch (def.scope) {
    case "self":
      return `${a}"id" = ${u}`
    case "owner":
      return `${a}"owner_id" = ${u}`
    case "device":
      return `${a}"device_id" in (select id from devices where owner_id = ${u})`
  }
}

function whereClause(req: DbRequest, def: TableDef, uid: string, p: Params, alias = "t") {
  const a = alias ? `${alias}.` : ""
  const parts = [scopeClause(def, uid, p, alias)]
  for (const f of req.filters ?? []) {
    const col = `${a}${q(checkColumn(def, f.column, req.table))}`
    if (f.op === "eq") parts.push(`${col} = ${p.add(f.value)}`)
    else if (f.op === "neq") parts.push(`${col} <> ${p.add(f.value)}`)
    else if (f.op === "in") {
      if (!Array.isArray(f.value)) throw new DbError("in() needs an array")
      parts.push(`${col} = any(${p.add(f.value)})`)
    } else if (f.op === "is") {
      if (f.value === null) parts.push(`${col} is null`)
      else if (f.value === true || f.value === false) parts.push(`${col} is ${f.value}`)
      else throw new DbError("is() supports null, true or false")
    } else throw new DbError(`Unsupported filter "${(f as any).op}"`)
  }
  return ` where ${parts.join(" and ")}`
}

/** Validate a row being written and enforce ownership columns. */
async function prepareRow(def: TableDef, table: string, row: Record<string, unknown>, uid: string, isInsert: boolean) {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    checkColumn(def, k, table)
    const writableOnInsert = def.scope === "self" && k === "id"
    if (def.readOnly?.includes(k) && !(isInsert && writableOnInsert)) {
      throw new DbError(`Column "${k}" on "${table}" is read-only`)
    }
    out[k] = v
  }

  if (def.scope === "self") {
    if (isInsert) out.id = uid
    else if ("id" in out && out.id !== uid) throw new DbError("Not allowed", 403)
  }
  if (def.scope === "owner") {
    if ("owner_id" in out && out.owner_id !== uid) throw new DbError("Not allowed", 403)
    if (isInsert) out.owner_id = uid
  }
  if (def.scope === "device" && ("device_id" in out || isInsert)) {
    const owned = await query(`select 1 from devices where id = $1 and owner_id = $2`, [out.device_id ?? null, uid])
    if (!owned.length) throw new DbError("Device not found", 403)
  }
  if ("compartment_id" in out && out.compartment_id != null) {
    const owned = await query(
      `select 1 from compartments c join devices d on d.id = c.device_id where c.id = $1 and d.owner_id = $2`,
      [out.compartment_id, uid],
    )
    if (!owned.length) throw new DbError("Compartment not found", 403)
  }
  return out
}

export async function execute(req: DbRequest, uid: string) {
  if (!req || typeof req.table !== "string") throw new DbError("Bad request")
  const def = tableDef(req.table)
  const T = q(req.table)
  const p = new Params()
  let sql: string

  switch (req.op) {
    case "select": {
      sql = `select ${buildSelectList(req.table, req.columns)} from ${T} t${whereClause(req, def, uid, p)}`
      if (req.order?.length) {
        sql += ` order by ${req.order
          .map((o) => `t.${q(checkColumn(def, o.column, req.table))} ${o.ascending === false ? "desc" : "asc"}`)
          .join(", ")}`
      }
      if (req.limit != null) sql += ` limit ${Math.max(0, Math.min(1000, Math.floor(Number(req.limit)) || 0))}`
      break
    }

    case "insert":
    case "upsert": {
      const rows = Array.isArray(req.values) ? req.values : req.values ? [req.values] : []
      if (!rows.length) throw new DbError("Nothing to insert")
      const prepared = []
      for (const r of rows) prepared.push(await prepareRow(def, req.table, r, uid, true))
      const cols = [...new Set(prepared.flatMap((r) => Object.keys(r)))]
      const tuples = prepared.map((r) => `(${cols.map((c) => (c in r ? p.add(r[c]) : "default")).join(", ")})`)
      sql = `insert into ${T} (${cols.map(q).join(", ")}) values ${tuples.join(", ")}`

      if (req.op === "upsert") {
        const target = (req.onConflict ?? "id").split(",").map((c) => q(checkColumn(def, c.trim(), req.table)))
        if (req.ignoreDuplicates) {
          sql += ` on conflict (${target.join(", ")}) do nothing`
        } else {
          const updatable = cols.filter((c) => !target.includes(q(c)))
          sql += updatable.length
            ? ` on conflict (${target.join(", ")}) do update set ${updatable
                .map((c) => `${q(c)} = excluded.${q(c)}`)
                .join(", ")} where ${scopeClause(def, uid, p, req.table)}`
            : ` on conflict (${target.join(", ")}) do nothing`
        }
      }
      sql += buildReturning(req.table, req.returning)
      break
    }

    case "update": {
      if (!req.values || Array.isArray(req.values)) throw new DbError("update() needs an object")
      const row = await prepareRow(def, req.table, req.values, uid, false)
      const cols = Object.keys(row)
      if (!cols.length) throw new DbError("Nothing to update")
      const set = cols.map((c) => `${q(c)} = ${p.add(row[c])}`).join(", ")
      sql = `update ${T} t set ${set}${whereClause(req, def, uid, p)}${buildReturning(req.table, req.returning)}`
      break
    }

    case "delete": {
      sql = `delete from ${T} t${whereClause(req, def, uid, p)}${buildReturning(req.table, req.returning)}`
      break
    }

    default:
      throw new DbError(`Unsupported operation "${(req as any).op}"`)
  }

  const rows = await query(sql, p.values)
  const wantsRows = req.op === "select" || !!req.returning

  if (req.single) {
    if (rows.length > 1) throw new DbError("Multiple rows returned", 406, "PGRST116")
    if (!rows.length) {
      if (req.single === "single") throw new DbError("No rows returned", 406, "PGRST116")
      return null
    }
    return rows[0]
  }
  return wantsRows ? rows : null
}
