// Applies db/schema.sql to the Neon database in DATABASE_URL.
// Usage: pnpm db:setup   (reads .env.local if DATABASE_URL isn't already set)
import { readFileSync, existsSync } from "node:fs"
import { neon } from "@neondatabase/serverless"

if (!process.env.DATABASE_URL && existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split("\n")) {
    const m = line.match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/)
    if (m) process.env.DATABASE_URL = m[1].replace(/^["']|["']$/g, "")
  }
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set (add it to .env.local)")
  process.exit(1)
}

// Split on semicolons that are outside $$-quoted function bodies.
function statements(sqlText) {
  const out = []
  let cur = ""
  let inDollar = false
  for (const line of sqlText.split("\n")) {
    if (/^\s*--/.test(line) && !inDollar) continue
    cur += line + "\n"
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inDollar = !inDollar
    if (!inDollar && /;\s*$/.test(line)) {
      out.push(cur.trim())
      cur = ""
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const sql = neon(process.env.DATABASE_URL)
const list = statements(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"))
for (const stmt of list) await sql.query(stmt)
console.log(`Applied ${list.length} statements from db/schema.sql`)
