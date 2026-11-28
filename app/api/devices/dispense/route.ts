import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import { findDevice, readBody } from "@/lib/devices/device-auth"

// POST — ESP32 reports a dispense attempt (success / missed / jammed).
export async function POST(req: NextRequest) {
  const body = await readBody(req)
  const deviceKey = body.device_key ?? body.key
  const slot = Number(body.slot)
  let compId: string | null = body.comp_id ?? body.compartment_id ?? null
  const status = String(body.status ?? "success")
  const triggeredBy = String(body.triggered_by ?? "schedule")

  if (!deviceKey) return NextResponse.json({ error: "device_key required" }, { status: 401 })
  if (!slot || !status) return NextResponse.json({ error: "slot and status required" }, { status: 400 })

  const device = await findDevice(deviceKey)
  if (!device) return NextResponse.json({ error: "Unknown device" }, { status: 403 })

  const sql = getSql()

  // Resolve the compartment from the slot (or verify the one supplied belongs to this device).
  const [comp] = compId
    ? await sql`select id, medication_name from compartments where id = ${compId} and device_id = ${device.id}`
    : await sql`select id, medication_name from compartments where device_id = ${device.id} and slot = ${slot}`
  compId = comp?.id ?? null
  const med = comp?.medication_name as string | null | undefined

  await sql`
    insert into dispense_events (device_id, compartment_id, slot, status, triggered_by, dispensed_at)
    values (${device.id}, ${compId}, ${slot}, ${status}, ${triggeredBy}, now())`

  if (triggeredBy === "manual") {
    await sql`
      update dispense_commands set status = 'done', executed_at = now()
      where device_id = ${device.id} and slot = ${slot} and status = 'pending'`
  }

  if (status === "missed" || status === "jammed") {
    const forMed = med ? ` for ${med}` : ""
    const isJam = status === "jammed"
    await sql`
      insert into notifications (owner_id, title, body, category) values (
        ${device.owner_id},
        ${isJam ? `Dispenser Jammed: Slot ${slot}` : `Missed Dose: Slot ${slot}`},
        ${isJam
          ? `The dispenser jammed in slot ${slot}${forMed}. Check the device.`
          : `The scheduled dose in slot ${slot}${forMed} was not dispensed.`},
        ${isJam ? "jammed" : "missed_dose"})`
  }

  if (status === "success" && compId) {
    const [updated] = await sql`
      update compartments set pill_count = pill_count - 1, updated_at = now()
      where id = ${compId} and pill_count > 0
      returning pill_count`

    if (updated && updated.pill_count < 5) {
      const withMed = med ? ` (${med})` : ""
      await sql`
        insert into notifications (owner_id, title, body, category) values (
          ${device.owner_id},
          ${`Low Stock: Slot ${slot}`},
          ${`Slot ${slot}${withMed} has fewer than 5 pills remaining.`},
          'low_stock')`
    }
  }

  return NextResponse.json({ ok: true })
}
