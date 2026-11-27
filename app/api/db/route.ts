import { NextRequest, NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/auth/session"
import { DbError, execute, type DbRequest } from "@/lib/db/access"

export async function POST(req: NextRequest) {
  const user = await getCurrentUser()
  if (!user) {
    return NextResponse.json({ data: null, error: { message: "Not signed in", code: "401" } }, { status: 401 })
  }

  let body: DbRequest
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ data: null, error: { message: "Invalid JSON" } }, { status: 400 })
  }

  try {
    const data = await execute(body, user.id)
    return NextResponse.json({ data, error: null })
  } catch (e: any) {
    if (e instanceof DbError) {
      return NextResponse.json({ data: null, error: { message: e.message, code: e.code } }, { status: e.status })
    }
    // Postgres errors (constraint violations etc.) carry a SQLSTATE code.
    if (typeof e?.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) {
      const message = e.code === "23505" ? "That value is already in use." : e.message
      return NextResponse.json({ data: null, error: { message, code: e.code } }, { status: 400 })
    }
    console.error("[api/db]", e)
    return NextResponse.json({ data: null, error: { message: "Database error" } }, { status: 500 })
  }
}
