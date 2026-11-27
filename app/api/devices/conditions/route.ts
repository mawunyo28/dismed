import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import { readBody } from "@/lib/devices/device-auth"

// POST — device logs temperature / humidity readings.
export async function POST(req: NextRequest) {
  const { temperature, humidity } = await readBody(req)

  const t = parseFloat(temperature)
  const h = parseFloat(humidity)
  if (Number.isNaN(t) || Number.isNaN(h)) {
    return NextResponse.json({ error: "Missing environmental payload variables." }, { status: 400 })
  }

  await getSql()`insert into medibot (temperature, humidity) values (${t}, ${h})`
  return NextResponse.json({ success: true, message: "Data logged successfully" })
}
