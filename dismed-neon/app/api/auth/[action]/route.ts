import { NextRequest, NextResponse } from "next/server"
import { getSql } from "@/lib/db/sql"
import {
  createSession,
  destroySession,
  getCurrentUser,
  hashPassword,
  verifyPassword,
} from "@/lib/auth/session"

const fail = (message: string, status = 400) =>
  NextResponse.json({ error: { message } }, { status })

const normEmail = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "")

export async function GET(_req: NextRequest, ctx: { params: Promise<{ action: string }> }) {
  const { action } = await ctx.params
  if (action !== "user") return fail("Not found", 404)
  return NextResponse.json({ user: await getCurrentUser() })
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ action: string }> }) {
  const { action } = await ctx.params
  const body = await req.json().catch(() => ({}))
  const sql = getSql()

  try {
    switch (action) {
      case "signup": {
        const email = normEmail(body.email)
        const password = typeof body.password === "string" ? body.password : ""
        const fullName = typeof body.full_name === "string" ? body.full_name.trim() : ""
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Please enter a valid email address.")
        if (password.length < 8) return fail("Password must be at least 8 characters.")

        const hash = await hashPassword(password)
        let rows
        try {
          rows = await sql`
            with u as (
              insert into app_users (email, password_hash) values (${email}, ${hash}) returning id
            )
            insert into profiles (id, full_name) select id, ${fullName || null} from u returning id`
        } catch (e: any) {
          if (e?.code === "23505") return fail("An account with this email already exists.", 409)
          throw e
        }
        await createSession(rows[0].id)
        return NextResponse.json({ user: { id: rows[0].id, email, full_name: fullName || null } })
      }

      case "login": {
        const email = normEmail(body.email)
        const password = typeof body.password === "string" ? body.password : ""
        const rows = await sql`
          select u.id, u.email, u.password_hash, p.full_name
          from app_users u left join profiles p on p.id = u.id
          where u.email = ${email} limit 1`
        const ok = rows[0] && (await verifyPassword(password, rows[0].password_hash))
        if (!ok) return fail("Invalid login credentials", 401)
        await createSession(rows[0].id)
        const { id, full_name } = rows[0]
        return NextResponse.json({ user: { id, email: rows[0].email, full_name } })
      }

      case "logout": {
        await destroySession()
        return NextResponse.json({ ok: true })
      }

      default:
        return fail("Not found", 404)
    }
  } catch (e) {
    console.error(`[auth/${action}]`, e)
    return fail("Something went wrong. Please try again.", 500)
  }
}
