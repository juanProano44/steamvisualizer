import type { APIRoute } from "astro";
import { getPool } from "../../../lib/server/db";
import { json, originIsAllowed, readJson, requireAdmin } from "../../../lib/server/http";

export const prerender = false;

const resources = new Set(["users", "reviews", "games"]);

async function writeAudit(
  adminId: string,
  action: string,
  entity: string,
  entityId: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await getPool().query(
    `insert into public.admin_audit_log (admin_id, action, entity, entity_id, details)
     values ($1, $2, $3, $4, $5::jsonb)`,
    [adminId, action, entity, entityId, JSON.stringify(details)],
  );
}

export const GET: APIRoute = async ({ params, request }) => {
  const resource = params.resource ?? "";
  if (!resources.has(resource)) return json({ error: "Recurso de administración no encontrado." }, 404);
  const auth = await requireAdmin(request);
  if (auth.response) return auth.response;

  try {
    const pool = getPool();
    if (resource === "users") {
      const result = await pool.query(
        `select id, email, display_name, role, created_at, disabled_at
           from public.app_users
          order by created_at desc
          limit 500`,
      );
      return json({ users: result.rows });
    }
    if (resource === "reviews") {
      const result = await pool.query(
        `select r.id, r.app_id, g.name, u.email, u.display_name,
                r.rating, r.body, r.created_at, r.updated_at
           from public.reviews r
           join public.games g on g.app_id = r.app_id
           join public.app_users u on u.id = r.user_id
          order by r.updated_at desc
          limit 500`,
      );
      return json({ reviews: result.rows });
    }

    const country = new URL(request.url).searchParams.get("cc")?.toUpperCase() ?? "US";
    if (!/^[A-Z]{2}$/.test(country)) return json({ error: "El país no es válido." }, 400);
    const result = await pool.query(
      `select g.app_id, coalesce(g.name_override, g.name) as name, g.image,
              g.hidden, rp.country, rp.currency, rp.price_minor, rp.original_minor,
              rp.discount_percent, rp.checked_at,
              ov.price_minor as override_price_minor,
              ov.original_minor as override_original_minor,
              ov.reason as override_reason
         from public.games g
         left join public.regional_prices rp on rp.app_id = g.app_id and rp.country = $1
         left join public.game_price_overrides ov on ov.app_id = g.app_id and ov.country = $1
        order by g.updated_at desc
        limit 500`,
      [country],
    );
    return json({ games: result.rows, country });
  } catch (error) {
    console.error("Could not load administration resource:", error);
    return json({ error: "No se pudo cargar el recurso de administración." }, 503);
  }
};

export const PATCH: APIRoute = async ({ params, request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireAdmin(request);
  if (auth.response) return auth.response;
  const resource = params.resource ?? "";
  if (!resources.has(resource)) return json({ error: "Recurso de administración no encontrado." }, 404);
  const body = await readJson(request);
  if (!body) return json({ error: "El cuerpo debe ser JSON válido." }, 400);
  const pool = getPool();

  try {
    if (resource === "users") {
      const userId = typeof body.userId === "string" ? body.userId : "";
      if (!/^[0-9a-f-]{36}$/i.test(userId)) return json({ error: "El usuario no es válido." }, 400);
      if (userId === auth.user.id) {
        return json({ error: "No puedes modificar tu propio acceso de administrador aquí." }, 400);
      }
      const changes: string[] = [];
      const values: unknown[] = [];
      if (body.role === "user" || body.role === "admin") {
        values.push(body.role);
        changes.push(`role = $${values.length}`);
      }
      if (typeof body.disabled === "boolean") {
        values.push(body.disabled);
        changes.push(
          `disabled_at = case when $${values.length} then coalesce(disabled_at, now()) else null end`,
        );
        if (body.disabled) {
          await pool.query("delete from public.user_sessions where user_id = $1", [userId]);
        }
      }
      if (!changes.length) return json({ error: "No hay cambios válidos." }, 400);
      values.push(userId);
      const result = await pool.query(
        `update public.app_users set ${changes.join(", ")}
          where id = $${values.length}
          returning id, email, display_name, role, created_at, disabled_at`,
        values,
      );
      if (!result.rowCount) return json({ error: "No se encontró el usuario." }, 404);
      await writeAudit(auth.user.id, "user.update", "user", userId, {
        role: body.role,
        disabled: body.disabled,
      });
      return json({ user: result.rows[0] });
    }

    if (resource === "reviews") {
      const reviewId = typeof body.reviewId === "string" ? body.reviewId : "";
      if (!/^[0-9a-f-]{36}$/i.test(reviewId)) {
        return json({ error: "La opinión no es válida." }, 400);
      }
      const result = await pool.query(
        "delete from public.reviews where id = $1 returning id, app_id",
        [reviewId],
      );
      if (!result.rowCount) return json({ error: "No se encontró la opinión." }, 404);
      await writeAudit(auth.user.id, "review.delete", "review", reviewId, {
        appId: result.rows[0].app_id,
      });
      return json({ deleted: true });
    }

    const appId = typeof body.appId === "string" ? body.appId : String(body.appId ?? "");
    if (!/^[1-9]\d{0,14}$/.test(appId)) return json({ error: "El App ID no es válido." }, 400);
    const game = await pool.query("select app_id from public.games where app_id = $1", [appId]);
    if (!game.rowCount) return json({ error: "No se encontró el juego." }, 404);

    const gameChanges: string[] = [];
    const gameValues: unknown[] = [];
    if (typeof body.hidden === "boolean") {
      gameValues.push(body.hidden);
      gameChanges.push(`hidden = $${gameValues.length}`);
    }
    if (body.nameOverride === null || typeof body.nameOverride === "string") {
      const name =
        typeof body.nameOverride === "string" ? body.nameOverride.trim() : null;
      if (name && (name.length < 1 || name.length > 200)) {
        return json({ error: "El nombre corregido debe tener hasta 200 caracteres." }, 400);
      }
      gameValues.push(name);
      gameChanges.push(`name_override = $${gameValues.length}`);
    }
    if (body.imageOverride === null || typeof body.imageOverride === "string") {
      const image =
        typeof body.imageOverride === "string" ? body.imageOverride.trim() : null;
      if (image) {
        try {
          const parsed = new URL(image);
          if (
            parsed.protocol !== "https:" ||
            (parsed.hostname !== "steamstatic.com" &&
              !parsed.hostname.endsWith(".steamstatic.com"))
          ) {
            return json({ error: "La imagen debe ser una URL HTTPS de Steam." }, 400);
          }
        } catch {
          return json({ error: "La URL de imagen no es válida." }, 400);
        }
      }
      gameValues.push(image);
      gameChanges.push(`image_override = $${gameValues.length}`);
    }
    if (gameChanges.length) {
      gameValues.push(appId);
      await pool.query(
        `update public.games set ${gameChanges.join(", ")}, updated_at = now()
          where app_id = $${gameValues.length}`,
        gameValues,
      );
    }

    let priceOverrideApplied = false;
    if (body.price !== undefined || body.originalPrice !== undefined) {
      const country = typeof body.country === "string" ? body.country.toUpperCase() : "";
      const currency = typeof body.currency === "string" ? body.currency.toUpperCase() : "";
      const price = Number(body.price);
      const originalPrice = Number(body.originalPrice);
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (
        !/^[A-Z]{2}$/.test(country) ||
        !/^[A-Z]{3}$/.test(currency) ||
        !Number.isFinite(price) ||
        !Number.isFinite(originalPrice) ||
        price < 0 ||
        originalPrice < price ||
        reason.length < 3 ||
        reason.length > 500
      ) {
        return json(
          { error: "Indica país, moneda, precio, precio original y motivo válidos." },
          400,
        );
      }
      const digits = new Intl.NumberFormat("es", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2;
      const multiplier = 10 ** digits;
      const priceMinor = Math.round(price * multiplier);
      const originalMinor = Math.round(originalPrice * multiplier);
      if (!Number.isSafeInteger(priceMinor) || !Number.isSafeInteger(originalMinor)) {
        return json({ error: "El precio supera el límite permitido." }, 400);
      }
      await pool.query(
        `insert into public.game_price_overrides
          (app_id, country, price_minor, original_minor, currency, reason, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (app_id, country) do update
           set price_minor = excluded.price_minor,
               original_minor = excluded.original_minor,
               currency = excluded.currency,
               reason = excluded.reason,
               updated_by = excluded.updated_by,
               updated_at = now()`,
        [appId, country, priceMinor, originalMinor, currency, reason, auth.user.id],
      );
      await pool.query(
        `update public.regional_prices
            set price_minor = $3, original_minor = $4, currency = $5,
                discount_percent = case when $4 = 0 then 0
                  else round((1 - $3::numeric / $4) * 100)::smallint end,
                is_free = ($3 = 0), checked_at = now()
          where app_id = $1 and country = $2`,
        [appId, country, priceMinor, originalMinor, currency],
      );
      priceOverrideApplied = true;
    }

    if (!gameChanges.length && !priceOverrideApplied) {
      return json({ error: "No hay cambios para aplicar." }, 400);
    }
    await writeAudit(auth.user.id, "game.update", "game", appId, {
      hidden: body.hidden,
      hasNameOverride: body.nameOverride !== undefined,
      hasImageOverride: body.imageOverride !== undefined,
      priceOverrideApplied,
    });
    return json({ updated: true, appId });
  } catch (error) {
    console.error("Could not update administration resource:", error);
    return json({ error: "No se pudo aplicar el cambio administrativo." }, 503);
  }
};

export const ALL: APIRoute = async () =>
  json({ error: "Usa GET para consultar o PATCH para modificar." }, 405, { Allow: "GET, PATCH" });
