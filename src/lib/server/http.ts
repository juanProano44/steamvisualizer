import { createHash, randomBytes, scrypt as callbackScrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { PoolClient, QueryResultRow } from "pg";
import { getPool } from "./db";

const scrypt = promisify(callbackScrypt);
const SESSION_COOKIE = "steam_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

export interface AuthenticatedUser extends QueryResultRow {
  id: string;
  email: string;
  display_name: string;
  role: "user" | "admin";
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

export function methodNotAllowed(allowed: string[]): Response {
  return json({ error: `Método no permitido. Usa ${allowed.join(" o ")}.` }, 405, {
    Allow: allowed.join(", "),
  });
}

export function originIsAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return null;
  }
  const raw = await request.text();
  if (raw.length > 20_000) return null;
  try {
    const body: unknown = JSON.parse(raw);
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sessionToken(request: Request): string | null {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  for (const cookie of cookies) {
    const [name, ...parts] = cookie.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(parts.join("=")) || null;
  }
  return null;
}

export async function getAuthenticatedUser(request: Request): Promise<AuthenticatedUser | null> {
  const token = sessionToken(request);
  if (!token || token.length > 100) return null;

  const result = await getPool().query<AuthenticatedUser>(
    `select u.id, u.email, u.display_name, u.role
       from public.user_sessions s
       join public.app_users u on u.id = s.user_id
      where s.token_hash = $1
        and s.expires_at > now()
        and u.disabled_at is null
      limit 1`,
    [sha256(token)],
  );
  if (!result.rows[0]) return null;

  await getPool().query(
    `update public.user_sessions
        set last_seen_at = now()
      where token_hash = $1 and last_seen_at < now() - interval '10 minutes'`,
    [sha256(token)],
  );
  return result.rows[0];
}

export async function requireUser(request: Request): Promise<
  | { user: AuthenticatedUser; response?: never }
  | { user?: never; response: Response }
> {
  try {
    const user = await getAuthenticatedUser(request);
    return user
      ? { user }
      : { response: json({ error: "Inicia sesión para continuar." }, 401) };
  } catch (error) {
    console.error("Could not verify the current user:", error);
    return { response: json({ error: "No se pudo verificar la sesión." }, 503) };
  }
}

export async function requireAdmin(request: Request): Promise<
  | { user: AuthenticatedUser; response?: never }
  | { user?: never; response: Response }
> {
  const auth = await requireUser(request);
  if (auth.response) return auth;
  if (auth.user.role !== "admin") {
    return { response: json({ error: "Se requieren permisos de administración." }, 403) };
  }
  return auth;
}

export async function createSession(
  client: PoolClient,
  request: Request,
  userId: string,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await client.query(
    `insert into public.user_sessions (token_hash, user_id, expires_at)
     values ($1, $2, now() + interval '14 days')`,
    [sha256(token), userId],
  );
  const secure =
    new URL(request.url).protocol === "https:" || process.env.NODE_ENV === "production"
      ? "; Secure"
      : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export function clearSessionCookie(request: Request): string {
  const secure =
    new URL(request.url).protocol === "https:" || process.env.NODE_ENV === "production"
      ? "; Secure"
      : "";
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export async function revokeSession(request: Request): Promise<void> {
  const token = sessionToken(request);
  if (token) {
    await getPool().query("delete from public.user_sessions where token_hash = $1", [sha256(token)]);
  }
}

export async function makePasswordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltPart, hashPart, extra] = encoded.split("$");
  if (algorithm !== "scrypt" || !saltPart || !hashPart || extra !== undefined) return false;
  try {
    const salt = Buffer.from(saltPart, "base64url");
    const expected = Buffer.from(hashPart, "base64url");
    if (salt.length !== 16 || expected.length !== 64) return false;
    const actual = (await scrypt(password, salt, expected.length)) as Buffer;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
