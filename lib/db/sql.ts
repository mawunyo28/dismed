import "server-only"
import { neon, type NeonQueryFunction } from "@neondatabase/serverless"

let client: NeonQueryFunction<false, false> | null = null

/** Neon HTTP client. Use as a tagged template: await sql`select ... where id = ${id}` */
export function getSql() {
  if (!client) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error("DATABASE_URL is not set")
    client = neon(url)
  }
  return client
}

/** Run a parameterised query built at runtime ($1, $2, ...). */
export async function query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await getSql().query(text, params)) as T[]
}
