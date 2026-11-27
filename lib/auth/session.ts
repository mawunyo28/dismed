import "server-only"
import { cookies } from "next/headers"
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from "node:crypto"
import { promisify } from "node:util"
import { getSql } from "@/lib/db/sql"

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>

export const SESSION_COOKIE = "dismed_session"
const SESSION_DAYS = 30

export interface SessionUser {
  id: string
  email: string
  full_name: string | null
}

// ── Passwords (scrypt, stored as "scrypt$<salt hex>$<hash hex>") ─────────────

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, 64)
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`
}

export async function verifyPassword(password: string, stored: string) {
  const [scheme, saltHex, hashHex] = stored.split("$")
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, "hex")
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length)
  return timingSafeEqual(actual, expected)
}

// ── Sessions ─────────────────────────────────────────────────────────────────

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex")

export async function createSession(userId: string) {
  const sql = getSql()
  const token = randomBytes(32).toString("base64url")
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5)
  await sql`insert into app_sessions (token_hash, user_id, expires_at)
            values (${sha256(token)}, ${userId}, ${expires.toISOString()})`
  const jar = await cookies()
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires,
  })
}

export async function destroySession() {
  const jar = await cookies()
  const token = jar.get(SESSION_COOKIE)?.value
  if (token) await getSql()`delete from app_sessions where token_hash = ${sha256(token)}`
  jar.delete(SESSION_COOKIE)
}

/** The signed-in user for this request, or null. */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value
  if (!token) return null
  const rows = await getSql()`
    select u.id, u.email, p.full_name
    from app_sessions s
    join app_users u on u.id = s.user_id
    left join profiles p on p.id = u.id
    where s.token_hash = ${sha256(token)} and s.expires_at > now()
    limit 1`
  return (rows[0] as SessionUser | undefined) ?? null
}
