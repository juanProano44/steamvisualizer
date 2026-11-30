import type { APIRoute } from "astro";
import { getPool } from "../../lib/server/db";
import { json, originIsAllowed, readJson, requireUser } from "../../lib/server/http";

export const prerender = false;

function appIdFromUrl(request: Request): string | null {
  const appId = new URL(request.url).searchParams.get("appId");
  return appId && /^[1-9]\d{0,14}$/.test(appId) ? appId : null;
}

export const GET: APIRoute = async ({ request }) => {
  const appId = appIdFromUrl(request);
  if (!appId) return json({ error: "El App ID no es válido." }, 400);
  try {
    const result = await getPool().query(
      `select r.id, r.app_id, r.rating, r.body, r.created_at, r.updated_at,
              u.display_name
         from public.reviews r
         join public.app_users u on u.id = r.user_id
         join public.games g on g.app_id = r.app_id
        where r.app_id = $1 and not g.hidden and u.disabled_at is null
        order by r.updated_at desc
        limit 100`,
      [appId],
    );
    const aggregate = await getPool().query<{ average: string | null; count: string }>(
      `select round(avg(r.rating)::numeric, 1)::text as average, count(*)::text as count
         from public.reviews r
         join public.games g on g.app_id = r.app_id
        where r.app_id = $1 and not g.hidden`,
      [appId],
    );
    return json({ reviews: result.rows, summary: aggregate.rows[0] });
  } catch (error) {
    console.error("Could not load reviews:", error);
    return json({ error: "No se pudieron cargar las opiniones." }, 503);
  }
};

export const POST: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  const body = await readJson(request);
  if (!body) return json({ error: "El cuerpo debe ser JSON válido." }, 400);

  const appId = typeof body.appId === "string" ? body.appId : String(body.appId ?? "");
  const rating = Number(body.rating);
  const content = typeof body.body === "string" ? body.body.trim() : "";
  if (!/^[1-9]\d{0,14}$/.test(appId)) return json({ error: "El App ID no es válido." }, 400);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return json({ error: "La puntuación debe estar entre 1 y 5." }, 400);
  }
  if (content.length < 1 || content.length > 2000) {
    return json({ error: "La opinión debe tener entre 1 y 2000 caracteres." }, 400);
  }

  try {
    const result = await getPool().query(
      `insert into public.reviews (user_id, app_id, rating, body)
       select $1, g.app_id, $3, $4
         from public.games g
        where g.app_id = $2 and not g.hidden
       on conflict (user_id, app_id) do update
         set rating = excluded.rating, body = excluded.body, updated_at = now()
       returning id, app_id, rating, body, created_at, updated_at`,
      [auth.user.id, appId, rating, content],
    );
    if (!result.rowCount) return json({ error: "El juego no está disponible para reseñas." }, 404);
    return json({ review: { ...result.rows[0], display_name: auth.user.display_name } }, 201);
  } catch (error) {
    console.error("Could not save review:", error);
    return json({ error: "No se pudo publicar la opinión." }, 503);
  }
};
