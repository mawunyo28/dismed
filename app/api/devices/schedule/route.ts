import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import { findDevice } from "@/lib/devices/device-auth"

const text = (body: string, status = 200) =>
  new NextResponse(body, { status, headers: { "Content-Type": "text/plain" } })

// GET — ESP32 fetches active schedules.
// CSV lines: HH:MM,slot,schedule_uuid,compartment_uuid,pills_per_dose
export async function GET(req: NextRequest) {
  const deviceKey = req.headers.get("x-device-key") ?? req.nextUrl.searchParams.get("key")
  if (!deviceKey) return text("error:no_key", 401)

  const device = await findDevice(deviceKey)
  if (!device) return text("error:unknown_device", 403)

  const rows = await getSql()`
    select s.id, to_char(s.dispense_time, 'HH24:MI') as time, s.compartment_id,
           coalesce(s.pills_per_dose, 1) as pills, coalesce(c.slot, 1) as slot
    from schedules s left join compartments c on c.id = s.compartment_id
    where s.device_id = ${device.id} and s.active
    order by s.dispense_time`

  return text(rows.map((s) => `${s.time},${s.slot},${s.id},${s.compartment_id},${s.pills}`).join("\n"))
}
