import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error("Usage: npm run admin:promote -- user@example.com");
}
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required.");
}

const databaseUrl = new URL(process.env.DATABASE_URL);
const certificatePath = process.env.DATABASE_SSL_CA;
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl:
    databaseUrl.hostname === "localhost" ||
    databaseUrl.hostname === "127.0.0.1" ||
    databaseUrl.hostname === "[::1]"
      ? false
      : {
          rejectUnauthorized: true,
          ...(certificatePath
            ? { ca: readFileSync(path.resolve(certificatePath), "utf8") }
            : {}),
        },
  connectionTimeoutMillis: 10_000,
});

try {
  await client.connect();
  const result = await client.query(
    `update public.app_users
        set role = 'admin'
      where lower(email) = $1 and disabled_at is null
      returning email`,
    [email],
  );
  if (!result.rowCount) {
    throw new Error("No active account exists for that email; register it first.");
  }
  console.log(`Administrator role granted to ${result.rows[0].email}.`);
} finally {
  await client.end();
}
