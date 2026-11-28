import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import { findDevice, readBody } from "@/lib/devices/device-auth"

const text = (body: string, status = 200) =>
  new NextResponse(body, { status, headers: { "Content-Type": "text/plain" } })

// GET — ESP32 polls for pending manual dispense commands.
// Returns plain text "none" or "slot:N:command_uuid"
export async function GET(req: NextRequest) {
  const deviceKey = req.headers.get("x-device-key") ?? req.nextUrl.searchParams.get("key")
  if (!deviceKey) return text("error:no_key", 401)

  const device = await findDevice(deviceKey)
  if (!device) return text("error:unknown_device", 403)

  const rows = await getSql()`
    select id, slot from dispense_commands
    where device_id = ${device.id} and status = 'pending'
    order by created_at limit 1`

  return text(rows.length ? `slot:${rows[0].slot}:${rows[0].id}` : "none")
}

// POST — ESP32 marks a command as done (fallback; /dispense usually does this).
export async function POST(req: NextRequest) {
  const body = await readBody(req)
  const deviceKey = body.device_key ?? body.key
  const commandId = body.command_id
  const result = body.result ?? "done"

  if (!deviceKey || !commandId) {
    return NextResponse.json({ error: "device_key and command_id required" }, { status: 400 })
  }

  const device = await findDevice(deviceKey)
  if (!device) return NextResponse.json({ error: "Unknown device" }, { status: 403 })

  await getSql()`
    update dispense_commands set status = ${String(result)}, executed_at = now()
    where id = ${commandId} and device_id = ${device.id}`

  return NextResponse.json({ ok: true })
}
