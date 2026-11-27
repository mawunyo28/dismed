import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import { readBody } from "@/lib/devices/device-auth"

export async function POST(req: NextRequest) {
  const body = await readBody(req)
  const deviceKey = req.headers.get("x-device-key") ?? body.device_key ?? body.key
  if (!deviceKey) return NextResponse.json({ error: "device_key required" }, { status: 401 })

  const rows = await getSql()`
    update devices set last_seen_at = now(), is_online = true
    where device_key = ${deviceKey} returning id`
  if (!rows.length) return NextResponse.json({ error: "Unknown device" }, { status: 403 })

  return NextResponse.json({ ok: true, device_id: rows[0].id })
}
