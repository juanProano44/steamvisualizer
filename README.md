# Steam Ofertas

Página en Astro que muestra los descuentos destacados de Steam. Los juegos se
consultan desde la API de la tienda al cargar la página; la región del navegador
se envía a Steam para mostrar sus precios locales. El servidor de Astro sirve
una ruta intermedia para evitar restricciones CORS del navegador.

## Desarrollo

```sh
npm install
npm run dev
```

## Producción

```sh
npm run build
npm start
```

El servidor escucha en el puerto `4321` por defecto. Puedes cambiarlo con la
variable de entorno `PORT`.
