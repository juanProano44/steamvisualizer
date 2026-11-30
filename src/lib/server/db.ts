import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const { Pool } = pg;

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured. See .env.example.");
  }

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

  pool ??= new Pool({
    connectionString,
    ssl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
  });
  return pool;
}
