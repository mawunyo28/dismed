import "server-only"
import { NextRequest } from "next/server"
import { getSql } from "@/lib/db/sql"

/** Parse a device request body (JSON or form-encoded) into a plain object. */
export async function readBody(req: NextRequest): Promise<Record<string, any>> {
  const type = req.headers.get("content-type") ?? ""
  if (type.includes("application/json")) return req.json().catch(() => ({}))
  const text = await req.text().catch(() => "")
  return Object.fromEntries(new URLSearchParams(text))
}

/** Look up a device by its key. */
export async function findDevice(deviceKey: string | null | undefined) {
  if (!deviceKey) return null
  const rows = await getSql()`select id, owner_id from devices where device_key = ${deviceKey} limit 1`
  return (rows[0] as { id: string; owner_id: string } | undefined) ?? null
}
