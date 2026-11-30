# Steam Ofertas

Página en Astro que combina ofertas y novedades con descuento de Steam, elimina
duplicados y descarta productos sin precio válido o que no son juegos. También
muestra juegos gratis con su propia etiqueta. Los precios se consultan en la
moneda de la tienda según el país de la solicitud o el locale del navegador; se
puede cambiar el código ISO de país desde la página.

El catálogo usa la búsqueda paginada de Steam (50 resultados por página), con
búsqueda y orden del lado de Steam. La lista se actualiza al cargar, cada cinco
minutos y al pulsar **Actualizar**. La cobertura depende de lo que Steam
publique en su índice de ofertas.

## Base de datos local

1. Copia `.env.example` a `.env` y configura `DATABASE_URL` con la URL directa
   de PostgreSQL de Supabase. No publiques ni incluyas `.env` en Git.
   Si Supabase presenta un error de certificado TLS, descarga el certificado CA
   desde **Project Settings → Database → SSL Configuration** y establece
   `DATABASE_SSL_CA` con la ruta local al archivo. La verificación del
   certificado permanece activada.
2. Ejecuta las migraciones idempotentes:

   ```sh
   npm run db:migrate
   ```

3. Registra tu cuenta desde la página y promuévela a administradora:

   ```sh
   npm run admin:promote -- tu-correo@example.com
   ```

### Aplicar el esquema desde Supabase

Si el entorno no puede conectarse al host directo de PostgreSQL, abre el
**SQL Editor** del proyecto en Supabase, crea una consulta y ejecuta el
contenido completo de
[`supabase/migrations/20261130100000_application_schema.sql`](./supabase/migrations/20261130100000_application_schema.sql).
Después, cuando tengas un entorno con acceso a la base, `npm run db:migrate`
puede ejecutarse para registrar la migración; el esquema es idempotente.

La aplicación nunca guarda ni devuelve contraseñas en texto claro. Usa hashes
scrypt y cookies de sesión `HttpOnly`. Los avisos de bajada son internos a la
aplicación; al abrirlos se comprueban hasta diez juegos guardados que lleven más
de 30 minutos sin revisar. No se envían correos.

El endpoint de Steam conserva una caché regional por 2 minutos. Los datos
guardados incluyen precios, historial, reseñas, listas, enlaces de compartir y
auditoría administrativa. Para acceso a la base, las tablas tienen RLS activado
y no conceden acceso directo a los roles `anon` ni `authenticated`; la app usa
el rol privado de PostgreSQL desde el servidor.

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
