import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const requestUrl = new URL(request.url);
  const country = requestUrl.searchParams.get("cc")?.toUpperCase();

  if (country && !/^[A-Z]{2}$/.test(country)) {
    return Response.json({ error: "El código de región no es válido." }, { status: 400 });
  }

  const steamUrl = new URL("https://store.steampowered.com/api/featuredcategories/");
  steamUrl.searchParams.set("l", "spanish");
  if (country) steamUrl.searchParams.set("cc", country);

  try {
    const response = await fetch(steamUrl, {
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      console.error(`Steam respondió con el estado ${response.status}.`);
      return Response.json(
        { error: "Steam no pudo devolver las ofertas en este momento." },
        { status: 502 },
      );
    }

    const data: unknown = await response.json();
    return Response.json(data, {
      headers: { "Cache-Control": "public, max-age=300, s-maxage=300" },
    });
  } catch (error) {
    console.error("No se pudieron consultar las ofertas de Steam:", error);
    return Response.json(
      { error: "No se pudo conectar con Steam en este momento." },
      { status: 502 },
    );
  }
};
