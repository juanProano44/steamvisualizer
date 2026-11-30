import type { APIRoute } from "astro";
import { getPool } from "../../lib/server/db";
import { json, originIsAllowed, readJson, requireUser } from "../../lib/server/http";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  try {
    const result = await getPool().query(
      `select n.id, n.kind, n.message, n.created_at, n.read_at,
              n.app_id,
              coalesce(g.name_override, g.name) as game_name
         from public.notifications n
         left join public.games g on g.app_id = n.app_id
        where n.user_id = $1
        order by n.created_at desc
        limit 100`,
      [auth.user.id],
    );
    return json({ notifications: result.rows });
  } catch (error) {
    console.error("Could not load notifications:", error);
    return json({ error: "No se pudieron cargar los avisos." }, 503);
  }
};

export const PATCH: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  const body = await readJson(request);
  const id = typeof body?.id === "string" ? body.id : "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "El aviso no es válido." }, 400);

  try {
    await getPool().query(
      "update public.notifications set read_at = now() where id = $1 and user_id = $2",
      [id, auth.user.id],
    );
    return json({ read: true });
  } catch (error) {
    console.error("Could not update notification:", error);
    return json({ error: "No se pudo marcar el aviso." }, 503);
  }
};
