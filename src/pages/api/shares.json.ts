import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";
import { getPool } from "../../lib/server/db";
import { json, originIsAllowed, requireUser, sha256 } from "../../lib/server/http";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;

  try {
    const token = randomBytes(32).toString("base64url");
    await getPool().query(
      "insert into public.share_links (user_id, token_hash) values ($1, $2)",
      [auth.user.id, sha256(token)],
    );
    const baseUrl = process.env.APP_BASE_URL || new URL(request.url).origin;
    return json({ url: `${baseUrl.replace(/\/$/, "")}/shared/${token}` }, 201);
  } catch (error) {
    console.error("Could not create wishlist share link:", error);
    return json({ error: "No se pudo crear el enlace." }, 503);
  }
};

export const GET: APIRoute = async ({ request }) => {
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  try {
    const result = await getPool().query(
      `select id, created_at, expires_at, revoked_at
         from public.share_links
        where user_id = $1
        order by created_at desc
        limit 100`,
      [auth.user.id],
    );
    return json({ shares: result.rows });
  } catch (error) {
    console.error("Could not load share links:", error);
    return json({ error: "No se pudieron cargar los enlaces." }, 503);
  }
};

export const DELETE: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "El enlace no es válido." }, 400);
  try {
    await getPool().query(
      "update public.share_links set revoked_at = now() where id = $1 and user_id = $2",
      [id, auth.user.id],
    );
    return json({ revoked: true });
  } catch (error) {
    console.error("Could not revoke share link:", error);
    return json({ error: "No se pudo revocar el enlace." }, 503);
  }
};
