import type { APIRoute } from "astro";
import { getPool } from "../../../lib/server/db";
import { json, originIsAllowed, requireUser } from "../../../lib/server/http";

export const prerender = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface WatchedGame {
  app_id: string;
  country: string;
}

interface SteamPrice {
  currency: string | null;
  final: number;
  initial: number;
  isFree: boolean;
}

async function getSteamPrice(appId: string, country: string): Promise<SteamPrice | null> {
  const url = new URL("https://store.steampowered.com/api/appdetails/");
  url.searchParams.set("appids", appId);
  url.searchParams.set("cc", country);
  url.searchParams.set("l", "spanish");
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 SteamOfertas/1.0" },
  });
  if (!response.ok) throw new Error(`Steam appdetails returned status ${response.status}.`);
  const data: unknown = await response.json();
  if (!isRecord(data) || !(appId in data)) return null;
  const app = data[appId];
  if (!isRecord(app) || app.success !== true) {
    return null;
  }
  const details = isRecord(app.data) ? app.data : null;
  if (!details) return null;
  const overview =
    isRecord(details.price_overview)
      ? details.price_overview
      : null;
  if (!overview) {
    if ("is_free" in details && details.is_free === true) {
      return { currency: null, final: 0, initial: 0, isFree: true };
    }
    return null;
  }
  if (
    typeof overview.currency !== "string" ||
    !/^[A-Z]{3}$/.test(overview.currency) ||
    typeof overview.final !== "number" ||
    !Number.isSafeInteger(overview.final) ||
    typeof overview.initial !== "number" ||
    !Number.isSafeInteger(overview.initial)
  ) {
    return null;
  }
  return {
    currency: overview.currency,
    final: overview.final,
    initial: overview.initial,
    isFree: overview.final === 0,
  };
}

async function updateWatchedPrice(game: WatchedGame, price: SteamPrice): Promise<boolean> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("begin");
    const previous = await client.query<{ price_minor: string; currency: string }>(
      `select price_minor, currency
         from public.regional_prices
        where app_id = $1 and country = $2
        for update`,
      [game.app_id, game.country],
    );
    const oldPrice = previous.rows[0] ? Number(previous.rows[0].price_minor) : null;
    const currency = price.currency ?? previous.rows[0]?.currency;
    if (!currency) throw new Error("Steam returned no currency for a free game in this region.");
    const discount =
      price.initial > 0
        ? Math.max(0, Math.min(100, Math.round((1 - price.final / price.initial) * 100)))
        : 0;
    await client.query(
      `insert into public.regional_prices
        (app_id, country, currency, price_minor, original_minor,
         discount_percent, is_free, checked_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (app_id, country) do update
         set currency = excluded.currency,
             price_minor = excluded.price_minor,
             original_minor = excluded.original_minor,
             discount_percent = excluded.discount_percent,
             is_free = excluded.is_free,
             checked_at = now()`,
      [
        game.app_id,
        game.country,
        currency,
        price.final,
        price.initial,
        discount,
        price.isFree,
      ],
    );

    if (oldPrice === null || oldPrice !== price.final) {
      await client.query(
        `insert into public.price_history
          (app_id, country, currency, price_minor, discount_percent)
         values ($1, $2, $3, $4, $5)`,
        [game.app_id, game.country, currency, price.final, discount],
      );
    }
    if (oldPrice !== null && price.final < oldPrice) {
      await client.query(
        `insert into public.notifications
          (user_id, app_id, kind, message, triggered_price_minor)
         select w.user_id, $1, 'price_drop',
                g.name || ' bajó de precio en ' || $2 || '.',
                $3
           from public.wishlists w
           join public.games g on g.app_id = w.app_id
          where w.app_id = $1 and w.country = $2
         on conflict (user_id, app_id, kind, triggered_price_minor)
           where kind = 'price_drop' and triggered_price_minor is not null
         do nothing`,
        [game.app_id, game.country, price.final],
      );
    }
    await client.query("commit");
    return true;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export const POST: APIRoute = async ({ request }) => {
  if (!originIsAllowed(request)) return json({ error: "Origen de solicitud no permitido." }, 403);
  const auth = await requireUser(request);
  if (auth.response) return auth.response;

  try {
    const result = await getPool().query<WatchedGame>(
      `select w.app_id::text, w.country::text
         from public.wishlists w
        where w.user_id = $1
          and not exists (
            select 1 from public.regional_prices rp
             where rp.app_id = w.app_id
               and rp.country = w.country
               and rp.checked_at > now() - interval '30 minutes'
          )
        order by w.created_at
        limit 10`,
      [auth.user.id],
    );

    let checked = 0;
    for (const game of result.rows) {
      const price = await getSteamPrice(game.app_id, game.country);
      if (price && (await updateWatchedPrice(game, price))) checked += 1;
    }
    return json({ checked, queued: result.rows.length });
  } catch (error) {
    console.error("Could not check wishlist prices:", error);
    return json({ error: "No se pudieron revisar los precios guardados." }, 503);
  }
};
