import type { APIRoute } from "astro";
import { getPool } from "../../../lib/server/db";
import { json, sha256 } from "../../../lib/server/http";

export const prerender = false;

export const GET: APIRoute = async ({ params }) => {
  const token = params.token ?? "";
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
    return json({ error: "El enlace no es válido." }, 404);
  }

  try {
    const result = await getPool().query(
      `select u.display_name, g.app_id as id,
              coalesce(g.name_override, g.name) as name,
              coalesce(g.image_override, g.image) as image
         from public.share_links s
         join public.app_users u on u.id = s.user_id
         left join public.wishlists w on w.user_id = s.user_id
         left join public.games g on g.app_id = w.app_id and not g.hidden
        where s.token_hash = $1
          and s.revoked_at is null
          and (s.expires_at is null or s.expires_at > now())
          and u.disabled_at is null
        order by w.created_at desc`,
      [sha256(token)],
    );
    if (!result.rowCount) return json({ error: "El enlace no existe o ya no está disponible." }, 404);
    return json({
      owner: result.rows[0].display_name,
      games: result.rows
        .filter((row) => row.id !== null)
        .map(({ display_name: _owner, ...game }) => game),
    });
  } catch (error) {
    console.error("Could not load shared wishlist:", error);
    return json({ error: "No se pudo cargar la lista compartida." }, 503);
  }
};
