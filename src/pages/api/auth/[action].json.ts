import type { APIRoute } from "astro";
import { randomBytes, scryptSync } from "node:crypto";
import { getPool } from "../../../lib/server/db";
import {
  clearSessionCookie,
  createSession,
  getAuthenticatedUser,
  json,
  makePasswordHash,
  methodNotAllowed,
  originIsAllowed,
  readJson,
  revokeSession,
  sha256,
  verifyPassword,
} from "../../../lib/server/http";

export const prerender = false;

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const dummySalt = randomBytes(16);
const dummyPasswordHash = `scrypt$${dummySalt.toString("base64url")}$${scryptSync(
  "not-a-real-user-password",
  dummySalt,
  64,
).toString("base64url")}`;

async function updateLoginAttempt(identity: string, success: boolean): Promise<boolean> {
  const pool = getPool();
  if (success) {
    await pool.query("delete from public.auth_attempts where identity_hash = $1", [identity]);
    return false;
  }

  const result = await pool.query<{ blocked_until: Date | null }>(
    `insert into public.auth_attempts as attempts
      (identity_hash, failed_count, window_started_at, blocked_until)
     values ($1, 1, now(), null)
     on conflict (identity_hash) do update
       set failed_count = case
             when attempts.window_started_at < now() - interval '15 minutes'
               then 1
             else attempts.failed_count + 1
           end,
           window_started_at = case
             when attempts.window_started_at < now() - interval '15 minutes'
               then now()
             else attempts.window_started_at
           end,
           blocked_until = case
             when (case
               when attempts.window_started_at < now() - interval '15 minutes'
                 then 1
               else attempts.failed_count + 1
             end) >= 5
               then now() + interval '15 minutes'
             else attempts.blocked_until
           end
     returning blocked_until`,
    [identity],
  );
  return Boolean(result.rows[0]?.blocked_until && result.rows[0].blocked_until > new Date());
}

export const POST: APIRoute = async ({ params, request, clientAddress }) => {
  if (!["register", "login", "logout"].includes(params.action ?? "")) {
    return json({ error: "Acción de autenticación no encontrada." }, 404);
  }
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);

  try {
    const pool = getPool();
    if (params.action === "logout") {
      await revokeSession(request);
      return json({ user: null }, 200, { "Set-Cookie": clearSessionCookie(request) });
    }

    const body = await readJson(request);
    if (!body) return json({ error: "El cuerpo debe ser JSON válido." }, 400);

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";

    if (!emailPattern.test(email) || email.length > 254) {
      return json({ error: "Introduce un correo electrónico válido." }, 400);
    }
    if (password.length < 12 || Buffer.byteLength(password, "utf8") > 1024) {
      return json({ error: "La contraseña debe tener entre 12 y 1024 bytes." }, 400);
    }

    if (params.action === "register") {
      const displayName =
        typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (displayName.length < 2 || displayName.length > 40) {
        return json({ error: "El nombre debe tener entre 2 y 40 caracteres." }, 400);
      }

      const passwordHash = await makePasswordHash(password);
      const client = await pool.connect();
      try {
        await client.query("begin");
        const inserted = await client.query<{
          id: string;
          email: string;
          display_name: string;
          role: "user" | "admin";
        }>(
          `insert into public.app_users (email, display_name, password_hash)
           values ($1, $2, $3)
           returning id, email, display_name, role`,
          [email, displayName, passwordHash],
        );
        const user = inserted.rows[0];
        const cookie = await createSession(client, request, user.id);
        await client.query("commit");
        return json(
          { user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role } },
          201,
          { "Set-Cookie": cookie },
        );
      } catch (error) {
        await client.query("rollback");
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "23505"
        ) {
          return json({ error: "Ya existe una cuenta con ese correo." }, 409);
        }
        throw error;
      } finally {
        client.release();
      }
    }

    const identity = sha256(`${clientAddress ?? "unknown"}:${email}`);
    const currentAttempt = await pool.query<{ blocked_until: Date | null }>(
      "select blocked_until from public.auth_attempts where identity_hash = $1",
      [identity],
    );
    if (
      currentAttempt.rows[0]?.blocked_until &&
      currentAttempt.rows[0].blocked_until > new Date()
    ) {
      return json({ error: "Demasiados intentos. Espera 15 minutos e inténtalo de nuevo." }, 429);
    }

    const result = await pool.query<{
      id: string;
      email: string;
      display_name: string;
      role: "user" | "admin";
      password_hash: string;
    }>(
      `select id, email, display_name, role, password_hash
         from public.app_users
        where lower(email) = $1 and disabled_at is null
        limit 1`,
      [email],
    );
    const account = result.rows[0];
    const valid = await verifyPassword(password, account?.password_hash ?? dummyPasswordHash);
    if (!account || !valid) {
      const blocked = await updateLoginAttempt(identity, false);
      return json(
        {
          error: blocked
            ? "Demasiados intentos. Espera 15 minutos e inténtalo de nuevo."
            : "Correo o contraseña incorrectos.",
        },
        blocked ? 429 : 401,
      );
    }

    await updateLoginAttempt(identity, true);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const cookie = await createSession(client, request, account.id);
      await client.query("commit");
      return json(
        {
          user: {
            id: account.id,
            email: account.email,
            displayName: account.display_name,
            role: account.role,
          },
        },
        200,
        { "Set-Cookie": cookie },
      );
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Authentication request failed:", error);
    return json({ error: "No se pudo completar la operación de cuenta." }, 503);
  }
};

export const GET: APIRoute = async ({ params, request }) => {
  if (params.action !== "me") return json({ error: "Ruta de autenticación no encontrada." }, 404);
  try {
    const user = await getAuthenticatedUser(request);
    return json({
      user: user
        ? {
            id: user.id,
            email: user.email,
            displayName: user.display_name,
            role: user.role,
          }
        : null,
    });
  } catch (error) {
    console.error("Could not load current user:", error);
    return json({ error: "No se pudo cargar la cuenta." }, 503);
  }
};

export const ALL: APIRoute = async ({ request }) => methodNotAllowed(
  request.method === "GET" ? ["GET"] : ["POST"],
);
