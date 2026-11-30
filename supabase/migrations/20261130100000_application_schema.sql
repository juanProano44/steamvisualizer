create table if not exists public.app_users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  display_name text not null,
  password_hash text not null,
  role text not null default 'user' check (role in ('user', 'admin')),
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);

create unique index if not exists app_users_email_lower_idx
  on public.app_users (lower(email));

create table if not exists public.user_sessions (
  token_hash text primary key,
  user_id uuid not null references public.app_users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists user_sessions_user_id_idx on public.user_sessions(user_id);
create index if not exists user_sessions_expiry_idx on public.user_sessions(expires_at);

create table if not exists public.games (
  app_id bigint primary key check (app_id > 0),
  name text not null,
  image text not null,
  platforms text[] not null default '{}',
  hidden boolean not null default false,
  name_override text,
  image_override text,
  updated_at timestamptz not null default now()
);

create table if not exists public.regional_prices (
  app_id bigint not null references public.games(app_id) on delete cascade,
  country char(2) not null,
  currency char(3) not null,
  price_minor bigint not null check (price_minor >= 0),
  original_minor bigint not null check (original_minor >= price_minor),
  discount_percent smallint not null check (discount_percent between 0 and 100),
  is_free boolean not null default false,
  discount_expires_at timestamptz,
  checked_at timestamptz not null default now(),
  primary key (app_id, country)
);

create index if not exists regional_prices_country_discount_idx
  on public.regional_prices(country, discount_percent desc, price_minor asc);

create table if not exists public.price_history (
  id bigint generated always as identity primary key,
  app_id bigint not null references public.games(app_id) on delete cascade,
  country char(2) not null,
  currency char(3) not null,
  price_minor bigint not null check (price_minor >= 0),
  discount_percent smallint not null check (discount_percent between 0 and 100),
  captured_at timestamptz not null default now()
);

create index if not exists price_history_app_country_captured_idx
  on public.price_history(app_id, country, captured_at desc);

create table if not exists public.wishlists (
  user_id uuid not null references public.app_users(id) on delete cascade,
  app_id bigint not null references public.games(app_id) on delete cascade,
  country char(2) not null default 'US',
  created_at timestamptz not null default now(),
  primary key (user_id, app_id)
);

create index if not exists wishlists_app_id_idx on public.wishlists(app_id);
create index if not exists wishlists_user_country_idx on public.wishlists(user_id, country);

create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.app_users(id) on delete cascade,
  app_id bigint not null references public.games(app_id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, app_id)
);

create index if not exists reviews_app_created_idx on public.reviews(app_id, created_at desc);

create table if not exists public.share_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.app_users(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.app_users(id) on delete cascade,
  app_id bigint references public.games(app_id) on delete set null,
  kind text not null check (kind in ('price_drop')),
  message text not null,
  triggered_price_minor bigint,
  created_at timestamptz not null default now(),
  read_at timestamptz
);

create index if not exists notifications_user_created_idx
  on public.notifications(user_id, created_at desc);
create unique index if not exists notifications_price_drop_once_idx
  on public.notifications(user_id, app_id, kind, triggered_price_minor)
  where kind = 'price_drop' and triggered_price_minor is not null;

create table if not exists public.game_price_overrides (
  app_id bigint not null references public.games(app_id) on delete cascade,
  country char(2) not null,
  price_minor bigint not null check (price_minor >= 0),
  original_minor bigint not null check (original_minor >= price_minor),
  currency char(3) not null,
  reason text not null check (char_length(reason) between 3 and 500),
  updated_by uuid not null references public.app_users(id),
  updated_at timestamptz not null default now(),
  primary key (app_id, country)
);

create table if not exists public.steam_catalog_cache (
  country char(2) not null,
  search_query text not null default '',
  sort_by text not null default 'Discount_DESC',
  start_offset integer not null check (start_offset >= 0),
  total_count integer not null check (total_count >= 0),
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (country, search_query, sort_by, start_offset)
);

create table if not exists public.auth_attempts (
  identity_hash text primary key,
  failed_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  blocked_until timestamptz
);

create table if not exists public.admin_audit_log (
  id bigint generated always as identity primary key,
  admin_id uuid not null references public.app_users(id),
  action text not null,
  entity text not null,
  entity_id text,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists admin_audit_created_idx
  on public.admin_audit_log(created_at desc);

alter table public.app_users enable row level security;
alter table public.user_sessions enable row level security;
alter table public.games enable row level security;
alter table public.regional_prices enable row level security;
alter table public.price_history enable row level security;
alter table public.wishlists enable row level security;
alter table public.reviews enable row level security;
alter table public.share_links enable row level security;
alter table public.notifications enable row level security;
alter table public.game_price_overrides enable row level security;
alter table public.steam_catalog_cache enable row level security;
alter table public.auth_attempts enable row level security;
alter table public.admin_audit_log enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public.app_users, public.user_sessions, public.games,
      public.regional_prices, public.price_history, public.wishlists,
      public.reviews, public.share_links, public.notifications,
      public.game_price_overrides, public.steam_catalog_cache,
      public.auth_attempts, public.admin_audit_log from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on public.app_users, public.user_sessions, public.games,
      public.regional_prices, public.price_history, public.wishlists,
      public.reviews, public.share_links, public.notifications,
      public.game_price_overrides, public.steam_catalog_cache,
      public.auth_attempts, public.admin_audit_log from authenticated';
  end if;
end
$$;

comment on table public.app_users is
  'Application accounts; password_hash contains scrypt hashes only, never raw passwords.';
comment on table public.share_links is
  'Only a SHA-256 digest of each bearer share token is stored.';
