import type { APIRoute } from "astro";
import { getPool } from "../../lib/server/db";
import { json, originIsAllowed, readJson, requireUser } from "../../lib/server/http";

export const prerender = false;

function validCountry(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value);
}

export const GET: APIRoute = async ({ request }) => {
  const auth = await requireUser(request);
  if (auth.response) return auth.response;

  const country = new URL(request.url).searchParams.get("cc")?.toUpperCase() ?? "US";
  if (!validCountry(country)) return json({ error: "El país no es válido." }, 400);

  try {
    const result = await getPool().query(
      `select g.app_id as id,
              coalesce(g.name_override, g.name) as name,
              coalesce(g.image_override, g.image) as image,
              g.platforms,
              w.country,
              rp.currency,
              coalesce(ov.price_minor, rp.price_minor) as price_minor,
              coalesce(ov.original_minor, rp.original_minor) as original_minor,
              rp.discount_percent,
              rp.is_free,
              w.created_at
         from public.wishlists w
         join public.games g on g.app_id = w.app_id
         left join public.regional_prices rp
           on rp.app_id = w.app_id and rp.country = $2
         left join public.game_price_overrides ov
           on ov.app_id = w.app_id and ov.country = $2
        where w.user_id = $1
        order by w.created_at desc`,
      [auth.user.id, country],
    );
    return json({ items: result.rows, country });
  } catch (error) {
    console.error("Could not load wishlist:", error);
    return json({ error: "No se pudo cargar tu lista." }, 503);
  }
};

export const POST: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;

  const body = await readJson(request);
  if (!body) return json({ error: "El cuerpo debe ser JSON válido." }, 400);
  const appId = typeof body.appId === "string" ? body.appId : String(body.appId ?? "");
  const country = typeof body.country === "string" ? body.country.toUpperCase() : "US";
  if (!/^[1-9]\d{0,14}$/.test(appId)) return json({ error: "El App ID no es válido." }, 400);
  if (!validCountry(country)) return json({ error: "El país no es válido." }, 400);

  try {
    const result = await getPool().query(
      `insert into public.wishlists (user_id, app_id, country)
       select $1, g.app_id, $3
         from public.games g
        where g.app_id = $2 and not g.hidden
       on conflict (user_id, app_id) do update set country = excluded.country
       returning app_id`,
      [auth.user.id, appId, country],
    );
    if (!result.rowCount) return json({ error: "Ese juego no está disponible en la lista." }, 404);
    return json({ saved: true, appId }, 201);
  } catch (error) {
    console.error("Could not save wishlist item:", error);
    return json({ error: "No se pudo guardar el juego." }, 503);
  }
};

export const DELETE: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;
  const appId = new URL(request.url).searchParams.get("appId") ?? "";
  if (!/^[1-9]\d{0,14}$/.test(appId)) return json({ error: "El App ID no es válido." }, 400);

  try {
    await getPool().query(
      "delete from public.wishlists where user_id = $1 and app_id = $2",
      [auth.user.id, appId],
    );
    return json({ saved: false, appId });
  } catch (error) {
    console.error("Could not remove wishlist item:", error);
    return json({ error: "No se pudo quitar el juego de la lista." }, 503);
  }
};
