import type { APIRoute } from "astro";
import * as cheerio from "cheerio";
import { getPool } from "../../lib/server/db";
import { json } from "../../lib/server/http";

export const prerender = false;

const pageSize = 50;
const pageCacheSeconds = 120;
const sortOptions = new Set(["Discount_DESC", "Price_ASC", "Price_DESC", "Reviews_DESC", "Name_ASC"]);

interface SteamDeal {
  id: string;
  name: string;
  discount: number;
  priceMinor: number;
  originalMinor: number;
  currency: string;
  image: string;
  free: boolean;
  platforms: string[];
  reviewSummary: string | null;
  reviewScore: string | null;
}

interface PageCache {
  items: SteamDeal[];
  currency: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getCountry(request: Request): string {
  const url = new URL(request.url);
  const country =
    url.searchParams.get("cc") ||
    request.headers.get("cf-ipcountry") ||
    request.headers.get("x-vercel-ip-country") ||
    request.headers.get("x-country-code") ||
    "US";
  return country.toUpperCase();
}

function parseDisplayPrice(value: string, digits: number): number | null {
  const normalized = value.replace(/[\s\u00a0\u202f]/g, "").replace(/[^\d.,'-]/g, "");
  const lastComma = normalized.lastIndexOf(",");
  const lastDot = normalized.lastIndexOf(".");
  const decimalIndex = Math.max(lastComma, lastDot);
  let numeric: string;

  if (decimalIndex >= 0 && normalized.length - decimalIndex - 1 === digits) {
    numeric =
      normalized.slice(0, decimalIndex).replace(/[.,']/g, "") +
      "." +
      normalized.slice(decimalIndex + 1);
  } else {
    numeric = normalized.replace(/[.,']/g, "");
  }

  const price = Number(numeric);
  return Number.isFinite(price) && price >= 0 ? Math.round(price * 10 ** digits) : null;
}

function parseSteamResults(html: string, currency: string): SteamDeal[] {
  const $ = cheerio.load(html);
  const digits = new Intl.NumberFormat("es", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits ?? 2;
  const byAppId = new Map<string, SteamDeal>();

  $("a.search_result_row").each((_, row) => {
    const element = $(row);
    const appMatch = /^App_(\d+)$/.exec(element.attr("data-ds-itemkey") ?? "");
    const dataAppId = element.attr("data-ds-appid") ?? "";
    if (!appMatch || appMatch[1] !== dataAppId) return;

    const name = element.find(".search_name .title").text().trim();
    const image = element.find(".search_capsule img").attr("src") ?? "";
    const priceBlock = element.find(".search_discount_block.discount_block").first();
    const finalMinor = Number(priceBlock.attr("data-price-final"));
    const discount = Number(priceBlock.attr("data-discount"));
    const finalText = element.find(".discount_final_price").first().text().trim();
    const originalText = element.find(".discount_original_price").first().text().trim();
    const parsedFinal = Number.isSafeInteger(finalMinor)
      ? finalMinor
      : parseDisplayPrice(finalText, digits);
    const parsedOriginal = parseDisplayPrice(originalText, digits);
    const looksFree = parsedFinal === 0 && /free|gratis/i.test(finalText);
    const discounted =
      Number.isInteger(discount) &&
      discount > 0 &&
      discount <= 100 &&
      parsedFinal !== null &&
      parsedOriginal !== null &&
      parsedOriginal > parsedFinal;

    if (!name || !image || parsedFinal === null || (!looksFree && !discounted)) return;

    const review = element.find(".search_review_summary").first();
    const reviewSummary = review.attr("data-tooltip-html");
    const platforms = element
      .find(".search_platforms .platform_img")
      .map((__, platform) => {
        const classes = $(platform).attr("class") ?? "";
        if (classes.includes("win")) return "Windows";
        if (classes.includes("mac")) return "macOS";
        if (classes.includes("linux")) return "Linux";
        return null;
      })
      .get()
      .filter(
        (platform): platform is "Windows" | "macOS" | "Linux" => platform !== null,
      );
    const originalMinor = looksFree ? 0 : parsedOriginal;
    if (originalMinor === null) return;
    const deal: SteamDeal = {
      id: appMatch[1],
      name,
      discount: looksFree ? 100 : discount,
      priceMinor: parsedFinal,
      originalMinor,
      currency,
      image,
      free: looksFree,
      platforms: [...new Set(platforms)],
      reviewSummary: reviewSummary
        ? cheerio.load(reviewSummary).text().replace(/\s+/g, " ").trim().slice(0, 400)
        : null,
      reviewScore: (review.attr("class") ?? "").match(/\b(positive|mixed|negative)\b/)?.[1] ?? null,
    };

    const previous = byAppId.get(deal.id);
    if (
      !previous ||
      deal.discount > previous.discount ||
      (deal.discount === previous.discount && deal.priceMinor < previous.priceMinor)
    ) {
      byAppId.set(deal.id, deal);
    }
  });

  return [...byAppId.values()];
}

async function getCurrency(country: string): Promise<string> {
  const url = new URL("https://store.steampowered.com/api/featuredcategories/");
  url.searchParams.set("cc", country);
  url.searchParams.set("l", "english");
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Steam currency lookup failed with status ${response.status}.`);
  const data: unknown = await response.json();
  if (!isRecord(data) || !isRecord(data.specials) || !Array.isArray(data.specials.items)) {
    throw new Error("Steam returned no regional currency metadata.");
  }
  for (const item of data.specials.items) {
    if (isRecord(item) && typeof item.currency === "string" && /^[A-Z]{3}$/.test(item.currency)) {
      return item.currency;
    }
  }
  throw new Error(`Steam returned no currency for ${country}.`);
}

async function fetchPage(
  country: string,
  query: string,
  start: number,
  sortBy: string,
): Promise<{ cache: PageCache; totalCount: number }> {
  const currency = await getCurrency(country);
  const url = new URL("https://store.steampowered.com/search/results/");
  url.searchParams.set("term", query);
  url.searchParams.set("start", String(start));
  url.searchParams.set("count", String(pageSize));
  url.searchParams.set("specials", "1");
  url.searchParams.set("infinite", "1");
  url.searchParams.set("cc", country);
  url.searchParams.set("l", "spanish");
  if (sortBy !== "Discount_DESC") url.searchParams.set("sort_by", sortBy);

  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 SteamOfertas/1.0" },
  });
  if (!response.ok) throw new Error(`Steam search failed with status ${response.status}.`);
  const data: unknown = await response.json();
  if (!isRecord(data) || typeof data.results_html !== "string") {
    throw new Error("Steam returned an invalid search response.");
  }
  const totalCount = Number(data.total_count);
  if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error("Steam returned an invalid search result count.");
  }

  const items = parseSteamResults(data.results_html, currency);
  if (totalCount > start && items.length === 0) {
    throw new Error(`Steam returned no valid games for result offset ${start}.`);
  }
  if (items.length) {
    items.sort((a, b) => b.discount - a.discount || a.priceMinor - b.priceMinor);
  }
  return { cache: { items, currency }, totalCount };
}

async function saveCatalogPage(
  country: string,
  query: string,
  sortBy: string,
  start: number,
  totalCount: number,
  cache: PageCache,
): Promise<void> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into public.steam_catalog_cache
        (country, search_query, sort_by, start_offset, total_count, payload, updated_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, now())
       on conflict (country, search_query, sort_by, start_offset) do update
         set total_count = excluded.total_count,
             payload = excluded.payload,
             updated_at = now()`,
      [country, query, sortBy, start, totalCount, JSON.stringify(cache)],
    );

    for (const deal of cache.items) {
      await client.query(
        `insert into public.games (app_id, name, image, platforms, updated_at)
         values ($1, $2, $3, $4, now())
         on conflict (app_id) do update
           set name = excluded.name,
               image = excluded.image,
               platforms = excluded.platforms,
               updated_at = now()`,
        [deal.id, deal.name, deal.image, deal.platforms],
      );

      const previous = await client.query<{
        price_minor: string;
        currency: string;
      }>(
        `select price_minor, currency
           from public.regional_prices
          where app_id = $1 and country = $2
          for update`,
        [deal.id, country],
      );
      const priorPrice = previous.rows[0] ? Number(previous.rows[0].price_minor) : null;
      const override = await client.query<{
        price_minor: string;
        original_minor: string;
        currency: string;
      }>(
        `select price_minor, original_minor, currency
           from public.game_price_overrides
          where app_id = $1 and country = $2`,
        [deal.id, country],
      );
      const priceMinor = Number(override.rows[0]?.price_minor ?? deal.priceMinor);
      const originalMinor = Number(override.rows[0]?.original_minor ?? deal.originalMinor);
      const currency = override.rows[0]?.currency ?? deal.currency;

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
          deal.id,
          country,
          currency,
          priceMinor,
          originalMinor,
          deal.free ? 100 : deal.discount,
          deal.free,
        ],
      );

      if (priorPrice === null || priorPrice !== priceMinor) {
        await client.query(
          `insert into public.price_history
            (app_id, country, currency, price_minor, discount_percent)
           values ($1, $2, $3, $4, $5)`,
          [deal.id, country, currency, priceMinor, deal.discount],
        );
      }

      if (priorPrice !== null && priceMinor < priorPrice) {
        await client.query(
          `insert into public.notifications
            (user_id, app_id, kind, message, triggered_price_minor)
           select w.user_id, $1, 'price_drop',
                  $2 || ' bajó de precio. Nuevo precio: ' || $3,
                  $4
             from public.wishlists w
            where w.app_id = $1 and w.country = $5
           on conflict (user_id, app_id, kind, triggered_price_minor)
             where kind = 'price_drop' and triggered_price_minor is not null
           do nothing`,
          [deal.id, deal.name, String(priceMinor), priceMinor, country],
        );
      }
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  const country = getCountry(request);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const start = Number(url.searchParams.get("start") ?? "0");
  const sortBy = url.searchParams.get("sort") ?? "Discount_DESC";
  const refresh = url.searchParams.get("refresh") === "1";

  if (!/^[A-Z]{2}$/.test(country)) return json({ error: "El país debe ser un código ISO de dos letras." }, 400);
  if (!Number.isSafeInteger(start) || start < 0 || start > 100_000 || start % pageSize !== 0) {
    return json({ error: `start debe ser múltiplo de ${pageSize}.` }, 400);
  }
  if (!sortOptions.has(sortBy)) return json({ error: "Orden no válido." }, 400);

  try {
    const pool = getPool();
    let cache: PageCache;
    let totalCount: number;
    const cachedPage = refresh
      ? { rows: [] }
      : await pool.query<{ payload: PageCache; total_count: number }>(
          `select payload, total_count
             from public.steam_catalog_cache
            where country = $1
              and search_query = $2
              and sort_by = $3
              and start_offset = $4
              and updated_at > now() - ($5 * interval '1 second')
            limit 1`,
          [country, query, sortBy, start, pageCacheSeconds],
        );
    if (cachedPage.rows[0]) {
      cache = cachedPage.rows[0].payload;
      totalCount = cachedPage.rows[0].total_count;
    } else {
      const fetched = await fetchPage(country, query, start, sortBy);
      cache = fetched.cache;
      totalCount = fetched.totalCount;
      await saveCatalogPage(country, query, sortBy, start, totalCount, cache);
    }

    const visible = await pool.query<{ app_id: string }>(
      `select app_id from public.games where app_id = any($1::bigint[]) and not hidden`,
      [cache.items.map((item) => item.id)],
    );
    const visibleIds = new Set(visible.rows.map((row) => row.app_id));
    const overrides = await pool.query<{
      app_id: string;
      name_override: string | null;
      image_override: string | null;
    }>(
      `select app_id, name_override, image_override
         from public.games
        where app_id = any($1::bigint[])`,
      [cache.items.map((item) => item.id)],
    );
    const overridesById = new Map(overrides.rows.map((row) => [row.app_id, row]));
    const priceOverrides = await pool.query<{
      app_id: string;
      price_minor: string;
      original_minor: string;
      currency: string;
    }>(
      `select app_id, price_minor, original_minor, currency
         from public.game_price_overrides
        where country = $1 and app_id = any($2::bigint[])`,
      [country, cache.items.map((item) => item.id)],
    );
    const pricesById = new Map(priceOverrides.rows.map((row) => [row.app_id, row]));
    const output = cache.items
      .filter((item) => visibleIds.has(item.id))
      .map((item) => {
        const override = overridesById.get(item.id);
        const priceOverride = pricesById.get(item.id);
        const currency = priceOverride?.currency ?? item.currency;
        const priceMinor = Number(priceOverride?.price_minor ?? item.priceMinor);
        const originalMinor = Number(priceOverride?.original_minor ?? item.originalMinor);
        const currencyDigits = new Intl.NumberFormat("es", {
          style: "currency",
          currency,
        }).resolvedOptions().maximumFractionDigits ?? 2;
        const divisor = 10 ** currencyDigits;
        const price = priceMinor / divisor;
        const original = originalMinor / divisor;
        return {
          ...item,
          name: override?.name_override ?? item.name,
          image: override?.image_override ?? item.image,
          currency,
          price,
          original,
          discount: price === 0 ? 100 : original > 0
            ? Math.round((1 - price / original) * 100)
            : item.discount,
          free: price === 0,
          priceMinor: undefined,
          originalMinor: undefined,
        };
      });

    return json({
      items: output,
      country,
      currency: cache.currency,
      start,
      pageSize,
      totalCount,
      hasPrevious: start > 0,
      hasNext: start + pageSize < totalCount,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Could not load discounted games:", error);
    return json(
      {
        error:
          error instanceof Error && error.message.includes("DATABASE_URL")
            ? "Configura DATABASE_URL para activar el catálogo y las cuentas."
            : "No se pudo cargar el catálogo de Steam.",
      },
      503,
    );
  }
};
