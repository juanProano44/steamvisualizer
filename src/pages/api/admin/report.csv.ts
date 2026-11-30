import type { APIRoute } from "astro";
import { getPool } from "../../../lib/server/db";
import { requireAdmin } from "../../../lib/server/http";

export const prerender = false;

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

export const GET: APIRoute = async ({ request }) => {
  const auth = await requireAdmin(request);
  if (auth.response) return auth.response;

  try {
    const result = await getPool().query(
      `select
         (select count(*) from public.app_users where disabled_at is null) as active_users,
         (select count(*) from public.games where not hidden) as visible_games,
         (select count(*) from public.reviews) as reviews,
         (select count(*) from public.wishlists) as wishlist_items,
         (select count(*) from public.notifications where read_at is null) as unread_notifications,
         (select count(*) from public.game_price_overrides) as price_overrides`,
    );
    const generated = new Date().toISOString();
    const entries = [
      ["report", "value"],
      ["generated_at", generated],
      ...Object.entries(result.rows[0]),
    ];
    const csv = entries.map((row) => row.map(csvCell).join(",")).join("\r\n");
    return new Response(`\uFEFF${csv}\r\n`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="steam-ofertas-report.csv"',
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("Could not generate administration report:", error);
    return Response.json({ error: "No se pudo generar el reporte." }, { status: 503 });
  }
};
