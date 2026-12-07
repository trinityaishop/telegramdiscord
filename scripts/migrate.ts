// Applies supabase/migrations/*.sql in order, once each, inside a transaction.
// Usage: DATABASE_URL=... npm run migrate [-- --seed]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
// Migrations need a session connection (port 5432), not the transaction pooler.
const sql = postgres(url.replace(":6543/", ":5432/"), { max: 1 });

await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
const applied = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
const dir = join(import.meta.dirname, "..", "supabase", "migrations");

for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  if (applied.has(file)) continue;
  await sql.begin(async (tx) => {
    await tx.unsafe(readFileSync(join(dir, file), "utf8"));
    await tx`insert into schema_migrations(name) values (${file})`;
  });
  console.log(`applied ${file}`);
}
if (process.argv.includes("--seed")) {
  await sql.unsafe(readFileSync(join(import.meta.dirname, "..", "supabase", "seed.sql"), "utf8"));
  console.log("seeded");
}
await sql.end();
