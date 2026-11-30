import "dotenv/config";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is required. Copy .env.example to .env and configure it.");
}

const root = path.dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = path.join(root, "..", "supabase", "migrations");
const databaseUrl = new URL(connectionString);
const certificatePath = process.env.DATABASE_SSL_CA;
const ssl =
  databaseUrl.hostname === "localhost" ||
  databaseUrl.hostname === "127.0.0.1" ||
  databaseUrl.hostname === "[::1]"
    ? false
    : {
        rejectUnauthorized: true,
        ...(certificatePath
          ? { ca: readFileSync(path.resolve(certificatePath), "utf8") }
          : {}),
      };
const client = new pg.Client({
  connectionString,
  ssl,
  connectionTimeoutMillis: 10_000,
});

try {
  await client.connect();
  await client.query(`
    create table if not exists public.schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);

  const files = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of files) {
    const alreadyApplied = await client.query(
      "select 1 from public.schema_migrations where name = $1",
      [name],
    );
    if (alreadyApplied.rowCount) {
      console.log(`Already applied: ${name}`);
      continue;
    }

    const sql = await readFile(path.join(migrationsDirectory, name), "utf8");
    await client.query("begin");
    try {
      await client.query(sql);
      await client.query("insert into public.schema_migrations (name) values ($1)", [name]);
      await client.query("commit");
      console.log(`Applied: ${name}`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }
} finally {
  await client.end();
}
