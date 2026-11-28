"use client"

/**
 * Browser data client backed by Neon (via /api/db and /api/auth).
 *
 * It keeps the small subset of the Supabase JS API this app uses
 * (from().select().eq().order()..., insert/update/delete/upsert, auth.*, channel())
 * so pages could move off Supabase with minimal changes. Every request is
 * authorised and scoped on the server; see lib/db/access.ts.
 */

export interface DbErrorShape {
  message: string
  code?: string
}
export interface DbResult<T = any> {
  data: T
  error: DbErrorShape | null
}

export interface AuthUser {
  id: string
  email: string
  full_name: string | null
  /** Kept for compatibility with code that read Supabase user metadata. */
  user_metadata: { full_name: string | null }
}

async function post<T>(url: string, body: unknown): Promise<DbResult<T>> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
    })
    const json = await res.json().catch(() => null)
    if (!json) return { data: null as T, error: { message: `Request failed (${res.status})` } }
    if (json.error) return { data: (json.data ?? null) as T, error: json.error }
    return { data: json.data as T, error: null }
  } catch (e) {
    return { data: null as T, error: { message: e instanceof Error ? e.message : "Network error" } }
  }
}

// ── Query builder ────────────────────────────────────────────────────────────

type Op = "select" | "insert" | "update" | "delete" | "upsert"

class QueryBuilder<T = any> implements PromiseLike<DbResult<T>> {
  private req: Record<string, any>

  constructor(table: string) {
    this.req = { table, op: "select", filters: [], order: [] }
  }

  select(columns = "*") {
    if (this.req.op === "select") this.req.columns = columns
    else this.req.returning = columns // insert(...).select("id")
    return this
  }
  insert(values: Record<string, unknown> | Record<string, unknown>[]) {
    return this.write("insert", values)
  }
  update(values: Record<string, unknown>) {
    return this.write("update", values)
  }
  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    opts: { onConflict?: string; ignoreDuplicates?: boolean } = {},
  ) {
    this.write("upsert", values)
    this.req.onConflict = opts.onConflict
    this.req.ignoreDuplicates = opts.ignoreDuplicates
    return this
  }
  delete() {
    this.req.op = "delete"
    return this
  }

  eq(column: string, value: unknown) {
    this.req.filters.push({ column, op: "eq", value })
    return this
  }
  neq(column: string, value: unknown) {
    this.req.filters.push({ column, op: "neq", value })
    return this
  }
  in(column: string, value: unknown[]) {
    this.req.filters.push({ column, op: "in", value })
    return this
  }
  is(column: string, value: null | boolean) {
    this.req.filters.push({ column, op: "is", value })
    return this
  }
  order(column: string, opts: { ascending?: boolean } = {}) {
    this.req.order.push({ column, ascending: opts.ascending !== false })
    return this
  }
  limit(n: number) {
    this.req.limit = n
    return this
  }
  single() {
    this.req.single = "single"
    return this as unknown as QueryBuilder<any>
  }
  maybeSingle() {
    this.req.single = "maybeSingle"
    return this as unknown as QueryBuilder<any>
  }

  private write(op: Op, values: unknown) {
    this.req.op = op
    this.req.values = values
    return this
  }

  then<R1 = DbResult<T>, R2 = never>(
    onfulfilled?: ((value: DbResult<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    return post<T>("/api/db", this.req).then(onfulfilled, onrejected)
  }
}

// ── Live updates (polling stand-in for Supabase realtime) ────────────────────

type ChangeEvent = "INSERT" | "UPDATE" | "DELETE" | "*"
interface ChangeSpec {
  event: ChangeEvent
  schema?: string
  table: string
  filter?: string // "column=eq.value"
}
type ChangeHandler = (payload: { eventType: string; new: any; old: any }) => void

const POLL_MS = 5000
/** For growing tables, watch the newest rows. */
const NEWEST_FIRST: Record<string, string> = {
  notifications: "created_at",
  dispense_events: "dispensed_at",
  dispense_commands: "created_at",
}

class Channel {
  private listeners: { spec: ChangeSpec; handler: ChangeHandler }[] = []
  private timers: ReturnType<typeof setInterval>[] = []

  constructor(public name: string) {}

  on(_type: "postgres_changes", spec: ChangeSpec, handler: ChangeHandler) {
    this.listeners.push({ spec, handler })
    return this
  }

  subscribe() {
    for (const { spec, handler } of this.listeners) {
      let snapshot: Map<string, string> | null = null

      const poll = async () => {
        if (typeof document !== "undefined" && document.hidden) return
        let qb = new QueryBuilder(spec.table).select("*")
        const m = spec.filter?.match(/^([a-z_]+)=eq\.(.+)$/)
        if (m) qb = qb.eq(m[1], m[2])
        const newestFirst = NEWEST_FIRST[spec.table]
        if (newestFirst) qb = qb.order(newestFirst, { ascending: false })
        const { data, error } = await qb.limit(200)
        if (error || !Array.isArray(data)) return

        const next = new Map<string, string>(data.map((r: any) => [r.id, JSON.stringify(r)]))
        if (snapshot) {
          for (const row of data as any[]) {
            const before = snapshot.get(row.id)
            if (before === undefined && (spec.event === "INSERT" || spec.event === "*")) {
              handler({ eventType: "INSERT", new: row, old: null })
            } else if (before !== undefined && before !== next.get(row.id) && (spec.event === "UPDATE" || spec.event === "*")) {
              handler({ eventType: "UPDATE", new: row, old: JSON.parse(before) })
            }
          }
          if (spec.event === "DELETE" || spec.event === "*") {
            for (const [id, before] of snapshot) {
              if (!next.has(id)) handler({ eventType: "DELETE", new: null, old: JSON.parse(before) })
            }
          }
        }
        snapshot = next
      }

      poll()
      this.timers.push(setInterval(poll, POLL_MS))
    }
    return this
  }

  unsubscribe() {
    this.timers.forEach(clearInterval)
    this.timers = []
  }
}

// ── Auth ─────────────────────────────────────────────────────────────────────

const toAuthUser = (u: any): AuthUser | null =>
  u ? { ...u, user_metadata: { full_name: u.full_name ?? null } } : null

const auth = {
  async getUser(): Promise<{ data: { user: AuthUser | null }; error: DbErrorShape | null }> {
    try {
      const res = await fetch("/api/auth/user", { credentials: "same-origin", cache: "no-store" })
      const json = await res.json()
      return { data: { user: toAuthUser(json.user) }, error: null }
    } catch (e) {
      return { data: { user: null }, error: { message: e instanceof Error ? e.message : "Network error" } }
    }
  },

  async signInWithPassword(creds: { email: string; password: string }) {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(creds),
    }).catch(() => null)
    const json = res ? await res.json().catch(() => ({})) : { error: { message: "Network error" } }
    const user = toAuthUser(json.user)
    return {
      data: { user, session: user ? { user } : null },
      error: json.error ?? null,
    }
  },

  async signUp(params: { email: string; password: string; options?: { data?: { full_name?: string } } }) {
    const res = await fetch("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: params.email,
        password: params.password,
        full_name: params.options?.data?.full_name,
      }),
    }).catch(() => null)
    const json = res ? await res.json().catch(() => ({})) : { error: { message: "Network error" } }
    const user = toAuthUser(json.user)
    return { data: { user, session: user ? { user } : null }, error: json.error ?? null }
  },

  async signOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => null)
    return { error: null }
  },
}

// ── Client ───────────────────────────────────────────────────────────────────

const client = {
  auth,
  from<T = any>(table: string) {
    return new QueryBuilder<T>(table)
  },
  channel(name: string) {
    return new Channel(name)
  },
  removeChannel(ch: Channel) {
    ch.unsubscribe()
  },
}

export type DbClient = typeof client

/** Returns the shared browser client (stable identity, safe in hook deps). */
export function createClient(): DbClient {
  return client
}
