-- Autokan: banco no Netlify Database (Postgres), a partir do banco que ficava no Supabase.
-- O esquema e as funções são os mesmos de supabase/migrations, em ordem, sem o que só existia lá
-- (regras RLS, permissões dos papéis anon/authenticated, pg_cron, Storage e cargas de dados).
-- Quem pode o quê agora é decidido pelo servidor (server/ops.mjs): o navegador só fala com /api.
-- A conta da requisição vai em app.user_id, que auth.uid() lê, então as funções continuam iguais.

-- ============================================================
-- Contas: o login é o Netlify Identity; aqui fica a conta de cada pessoa no Autokan
-- ============================================================
create schema if not exists auth;

create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb not null default '{}'::jsonb,   -- nome e aceite dos Termos (user_metadata do Identity)
  raw_app_meta_data jsonb not null default '{}'::jsonb,    -- provider: email ou google
  identity_id text unique,          -- usuário do Netlify Identity ligado a esta conta (pelo e-mail confirmado)
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz
);
create unique index users_email_unico on auth.users (lower(email));
comment on table auth.users is 'Contas do Autokan. O id é o mesmo do Supabase para as contas antigas; identity_id liga ao Netlify Identity.';

-- conta da requisição (o servidor grava em app.user_id dentro de cada transação)
create or replace function auth.uid() returns uuid language sql stable set search_path = '' as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- ============================================================
-- 20261105120000_schema.sql
-- ============================================================
-- giroauto · esquema completo do banco (Supabase / Postgres 17)
-- Tudo que o site guarda: marcas, modelos, versões, preços e histórico, fontes,
-- fotos e logos, alertas, notícias, curtidas, comentários, radar de lançamentos,
-- registro de mudanças, configurações e uma cópia bruta de cada documento original.

-- ============================================================
-- 0. Utilidades
-- ============================================================
create or replace function public.set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;

-- ============================================================
-- 1. Usuários e papéis
-- ============================================================
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  avatar_url text,
  role text not null default 'user' check (role in ('user','admin')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.profiles is 'Perfil público de cada usuário (nome exibido nos comentários) e papel (user/admin).';

-- e-mails que viram administradores automaticamente ao criar a conta
create table public.admin_emails (
  email text primary key,
  created_at timestamptz not null default now()
);

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.role = 'admin');
$$;

create or replace function public.my_role()
returns text language sql stable security definer set search_path = '' as $$
  select p.role from public.profiles p where p.id = (select auth.uid());
$$;

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name, avatar_url, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email,'@',1)),
    new.raw_user_meta_data->>'avatar_url',
    case when exists (select 1 from public.admin_emails a where lower(a.email) = lower(new.email)) then 'admin' else 'user' end
  );
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create trigger profiles_updated before update on public.profiles
  for each row execute function public.set_updated_at();

-- ============================================================
-- 2. Catálogo: marcas, modelos, versões
-- ============================================================
create table public.brands (
  id text primary key,                         -- slug: 'byd', 'mercedes-benz'
  name text not null,
  group_name text,                             -- grupo econômico (Stellantis, BYD Auto…)
  country text,                                -- país de origem da marca
  site_url text,                               -- site oficial no Brasil
  status text not null default 'on_sale',
  logo_media_id uuid,                          -- -> media (preenchido depois)
  raw jsonb not null default '{}'::jsonb,      -- documento original completo
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.models (
  id text primary key,                         -- 'byd-dolphin-mini'
  brand_id text not null references public.brands(id) on update cascade,
  name text not null,
  body text,                                   -- Hatch, Sedã, SUV, Picape, Esportivo, Minivan, Perua, Van
  status text not null default 'on_sale',
  price_min integer,
  price_max integer,
  photo_media_id uuid,                         -- -> media (foto do modelo)
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index models_brand_idx on public.models(brand_id);

create table public.versions (
  id text primary key,
  brand_id text not null references public.brands(id) on update cascade,
  model_id text not null references public.models(id) on update cascade,
  brand text,                                  -- nome da marca como exibido
  model text,                                  -- nome do modelo como exibido
  version text not null,                       -- nome da versão
  display_name text,
  model_year integer,
  status text not null default 'on_sale' check (status in ('on_sale','pre_order','announced','discontinued')),
  body text,
  -- preço atual
  price integer,
  price_kind text,                             -- 'sugerido' (tabela da montadora) | 'fipe'
  price_ref_month text,                        -- 'AAAA-MM'
  price_promo text,
  price_validity text,
  price_source_id text,
  -- motorização
  engine_desc text,
  fuel text,
  fuel_raw text,
  propulsion text,
  power_cv numeric,
  power_cv_status text,
  torque_kgfm numeric,
  displacement_l numeric,
  transmission text,
  transmission_raw text,
  drive text,
  turbo boolean,
  -- origem
  brand_country text,
  manufactured_in text,
  national boolean,
  -- demais dados
  highlights text[] not null default '{}',     -- pontos fortes
  specs jsonb not null default '{}'::jsonb,    -- dimensões, desempenho, consumo, segurança…
  quality jsonb not null default '{}'::jsonb,  -- completude da ficha
  notes text,
  source_ids text[] not null default '{}',
  image_refs jsonb not null default '[]'::jsonb,
  -- radar / novidades
  radar_item_id text,                          -- item do radar que criou/atualizou a versão
  new_since date,                              -- etiqueta "novo"
  updated_since date,                          -- etiqueta "atualizado"
  raw jsonb not null default '{}'::jsonb,
  catalog_row jsonb,                           -- linha compacta original da roleta
  created_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index versions_model_idx on public.versions(model_id);

create index versions_brand_idx on public.versions(brand_id);

create index versions_price_idx on public.versions(price) where status = 'on_sale';

create index versions_year_idx on public.versions(model_year);

-- histórico de preços (nada se perde quando o preço muda)
create table public.version_prices (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  price integer,
  price_kind text,
  ref_month text,
  promo text,
  source_id text,
  valid_from date,
  valid_until date,                            -- null = preço vigente
  recorded_at timestamptz not null default now()
);

create index version_prices_version_idx on public.version_prices(version_id);

-- fontes de cada dado/preço
create table public.sources (
  id text primary key,
  name text,
  url text,
  type text,
  consulted_at date,
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.version_sources (
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  source_id text not null references public.sources(id) on update cascade on delete cascade,
  primary key (version_id, source_id)
);

create index version_sources_source_idx on public.version_sources(source_id);

-- ============================================================
-- 3. Imagens (fotos dos modelos e logos das marcas)
-- ============================================================
create table public.media (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('model_photo','brand_logo','other')),
  owner_id text not null,                      -- model_id ou brand_id
  bucket text not null,                        -- 'car-photos' | 'brand-logos'
  storage_path text not null,                  -- caminho no Storage
  public_path text,                            -- caminho servido pelo site (backup estático)
  mime_type text,
  bytes integer,
  width integer,
  height integer,
  ai_generated boolean not null default false,
  is_current boolean not null default true,    -- imagem em uso (as antigas ficam guardadas)
  legacy_asset_id text,                        -- id no armazenamento antigo
  uploaded_at timestamptz,
  created_at timestamptz not null default now()
);

create index media_owner_idx on public.media(kind, owner_id) where is_current;

create unique index media_one_current on public.media(kind, owner_id) where is_current;

alter table public.brands add constraint brands_logo_fk foreign key (logo_media_id) references public.media(id) on delete set null;

alter table public.models add constraint models_photo_fk foreign key (photo_media_id) references public.media(id) on delete set null;

create index brands_logo_idx on public.brands(logo_media_id);

create index models_photo_idx on public.models(photo_media_id);

-- ============================================================
-- 4. Alertas e notícias por modelo
-- ============================================================
create table public.alerts (
  id bigint generated always as identity primary key,
  model_id text not null references public.models(id) on update cascade on delete cascade,
  kind text not null,                          -- recall | defeito | midia | servico
  title text not null,
  summary text,
  affects text,
  source text,
  url text,
  date date,
  created_at timestamptz not null default now()
);

create index alerts_model_idx on public.alerts(model_id);

create table public.news (
  id bigint generated always as identity primary key,
  model_id text not null references public.models(id) on update cascade on delete cascade,
  title text not null,
  summary text,
  source text,
  url text,
  date date,
  extra jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index news_model_idx on public.news(model_id);

-- ============================================================
-- 5. Comunidade: curtidas e comentários
-- ============================================================
create table public.votes (
  user_id uuid not null references auth.users(id) on delete cascade,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, version_id)
);

create index votes_version_idx on public.votes(version_id);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  model_id text not null references public.models(id) on update cascade on delete cascade,
  version_id text references public.versions(id) on update cascade on delete set null,  -- null = vale para todas as versões
  body text not null check (char_length(body) between 1 and 10000),
  legacy_user_id text,
  legacy_author text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index comments_model_idx on public.comments(model_id) where deleted_at is null;

create index comments_user_idx on public.comments(user_id);

create index comments_version_idx on public.comments(version_id);

create trigger comments_updated before update on public.comments
  for each row execute function public.set_updated_at();

-- curtidas e comentários do site antigo (ids de usuário antigos, antes do login novo)
create table public.legacy_votes (
  legacy_user_id text not null,
  car_id text not null,                        -- id usado no site antigo (versão ou modelo)
  voted_at timestamptz,
  claimed_by uuid references auth.users(id) on delete set null,
  primary key (legacy_user_id, car_id)
);

create index legacy_votes_claimed_idx on public.legacy_votes(claimed_by);

-- ============================================================
-- 6. Radar de lançamentos (admin)
-- ============================================================
create table public.radar_runs (
  id text primary key,                         -- 'AAAA-MM-DDTHH-MM'
  at timestamptz,
  summary text,
  highlights text[] not null default '{}',
  total integer,
  essential integer,
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.radar_items (
  id text primary key,                         -- 'AAAA-MM-DD-marca-modelo'
  run_id text references public.radar_runs(id) on update cascade on delete set null,
  title text not null,
  summary text,
  kind text,                                   -- novo_carro | nova_versao | preco | marca | fim_de_linha | evento | outro
  essential boolean not null default false,
  brand text,
  model text,
  model_id text,
  date date,
  source text,
  url text,
  in_db text,                                  -- sim | parcial | nao
  action text,
  add_payload jsonb,                           -- pacote pronto para "Adicionar ao banco"
  status text not null default 'novo' check (status in ('novo','feito','ignorado')),
  applied_at timestamptz,
  applied_log text[],
  applied_brand text,
  applied_model text,
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index radar_items_status_idx on public.radar_items(status);

create index radar_items_run_idx on public.radar_items(run_id);

create trigger radar_items_updated before update on public.radar_items
  for each row execute function public.set_updated_at();

create table public.change_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text,                                  -- 'radar', 'admin', 'pipeline'…
  radar_item_id text,
  model_id text,
  payload jsonb not null default '{}'::jsonb
);

-- ============================================================
-- 7. Configurações e cópia bruta de tudo
-- ============================================================
create table public.site_meta (
  key text primary key,                        -- imggroups, news_log, procedure, progress, brand_sites…
  value jsonb not null,
  updated_at timestamptz not null default now()
);

create table public.import_jobs (
  id text primary key,
  data jsonb not null,
  created_at timestamptz not null default now()
);

-- cada documento do banco antigo, exatamente como era (seguro contra perda)
create table public.legacy_records (
  collection text not null,
  doc_id text not null,
  data jsonb not null,
  exported_at timestamptz not null default now(),
  primary key (collection, doc_id)
);

-- updated_at automático
create trigger brands_updated before update on public.brands for each row execute function public.set_updated_at();

create trigger models_updated before update on public.models for each row execute function public.set_updated_at();

create trigger versions_updated before update on public.versions for each row execute function public.set_updated_at();

-- histórico automático: quando o preço de uma versão muda, o anterior é fechado e o novo aberto
create or replace function public.track_price_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.price is distinct from old.price or new.price_kind is distinct from old.price_kind then
    update public.version_prices set valid_until = current_date
      where version_id = new.id and valid_until is null;
    insert into public.version_prices(version_id, price, price_kind, ref_month, promo, source_id, valid_from)
      values (new.id, new.price, new.price_kind, new.price_ref_month, new.price_promo, new.price_source_id, current_date);
  end if;
  return new;
end $$;

create trigger versions_price_history after insert or update of price, price_kind on public.versions
  for each row execute function public.track_price_change();

-- ============================================================
-- 8. Leitura pronta para o site
-- ============================================================
-- roleta: todas as versões à venda, com marca, foto e logo
create or replace view public.catalog with (security_invoker = true) as
select v.id, v.model_id, v.brand_id, b.name as brand, m.name as model, v.version, v.model_year,
       v.price, v.price_kind, v.body, v.fuel, v.propulsion, v.transmission, v.power_cv, v.engine_desc,
       v.drive, v.turbo, v.highlights, v.status, v.new_since, v.updated_since, v.radar_item_id,
       b.country as brand_country, b.site_url as brand_site,
       pm.storage_path as photo_path, pm.public_path as photo_public_path, pm.ai_generated as photo_ai,
       lm.storage_path as logo_path, lm.public_path as logo_public_path
from public.versions v
join public.models m on m.id = v.model_id
join public.brands b on b.id = v.brand_id
left join public.media pm on pm.id = m.photo_media_id
left join public.media lm on lm.id = b.logo_media_id;

-- total de curtidas por versão (sem expor quem curtiu)
create or replace function public.vote_counts()
returns table(version_id text, votes bigint)
language sql stable security definer set search_path = '' as $$
  select v.version_id, count(*) from public.votes v group by v.version_id;
$$;

-- ============================================================
-- 20261105121000_import_tokens.sql
-- ============================================================
-- tokens de uso único para a função import-data (só o hash fica no banco)
create table public.import_tokens (
  token_sha256 text primary key,
  note text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- ============================================================
-- 20261105122000_tighten_function_grants.sql
-- ============================================================


-- ============================================================
-- 20261105130000_site_integracao.sql
-- ============================================================
-- quantas pessoas já curtiram algum carro (sem expor quem)
create or replace function public.vote_people()
returns bigint language sql stable security definer set search_path = '' as $$
  select count(distinct v.user_id) from public.votes v;
$$;

-- ============================================================
-- 20261105140000_price_changes.sql
-- ============================================================
-- mudanças de preço noticiadas: o site mostra o valor antigo, o novo, a validade e a fonte
create table public.price_changes (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  old_price integer not null check (old_price > 0),
  new_price integer not null check (new_price > 0),
  change_type text not null check (change_type in ('definitivo','promocional')),
  starts_on date,
  ends_on date,                                -- null = sem data de término informada
  reason text not null,                        -- por que o preço mudou, com as palavras do giroauto
  source_name text,
  source_url text not null check (source_url ~ '^https?://'),
  reported_on date,                            -- quando a fonte publicou ou foi consultada
  radar_item_id text,
  created_at timestamptz not null default now(),
  check (old_price <> new_price),
  unique (version_id, source_url)
);

create index price_changes_version_idx on public.price_changes(version_id);

-- ============================================================
-- 20261106180000_minha_garagem.sql
-- ============================================================
-- Minha garagem: carros que cada pessoa salvou para acompanhar e comparar.
-- Privada: cada pessoa vê, salva e tira só os próprios carros (como os favoritos, mas sem contagem pública
-- e sem mexer no ranking). Se a versão sai do banco ou a conta é apagada, o item some junto.
create table public.garage (
  user_id uuid not null references auth.users(id) on delete cascade,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, version_id)
);

comment on table public.garage is 'Minha garagem: carros que cada pessoa salvou para acompanhar e comparar. Privada: cada um vê só os seus.';

create index garage_version_id_idx on public.garage (version_id);

-- ============================================================
-- 20261106200000_feed_noticias.sql
-- ============================================================


-- ============================================================
-- 20261106210000_contato.sql
-- ============================================================
-- Formulário de contato (/contato): as mensagens entram pela função "contato" (com limite contra spam)
-- e só o admin lê, no painel (seção Mensagens). Ninguém lê nem grava direto pela chave pública.
create table public.contact_messages (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  name text not null check (char_length(name) between 1 and 120),
  email text not null check (char_length(email) between 3 and 200),
  subject text check (subject is null or char_length(subject) <= 160),
  message text not null check (char_length(message) between 5 and 5000),
  page text check (page is null or char_length(page) <= 300),
  user_id uuid references auth.users(id) on delete set null,
  ip_hash text,
  status text not null default 'nova' check (status in ('nova', 'lida', 'respondida', 'arquivada')),
  emailed_at timestamptz
);

comment on table public.contact_messages is 'Mensagens do formulário de contato. Entram pela função contato (service role); só o admin lê e muda o status.';

create index contact_messages_created_idx on public.contact_messages (created_at desc);

create index contact_messages_ip_idx on public.contact_messages (ip_hash, created_at);

-- ============================================================
-- 20261106230000_fichas_com_fonte.sql
-- ============================================================
-- Fichas técnicas com fonte por dado, FIPE separada do preço da montadora e registro de alterações reversível.
-- Cada dado técnico de uma versão é uma linha em version_specs, com a fonte (sources.id), o trecho que o confirma
-- e o lote (batch) em que entrou. Ao trocar um valor, a linha antiga fica guardada (is_current = false), então
-- qualquer lote pode ser desfeito. versions.specs passa a ser montado a partir daqui (refresh_version_specs) para o site ler.

create table public.version_specs (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on delete cascade,
  field text not null check (field ~ '^[a-z_]+\.[a-z0-9_]+$'),   -- grupo.campo, ex.: consumo.etanol_cidade_kml
  value_num numeric,
  value_text text,
  unit text,
  source_id text not null references public.sources(id),
  source_detail text,              -- trecho/linha da fonte que confirma o dado (ex.: "PBEV: CHEVROLET ONIX LTZ 1.0T A-6 F")
  ref_period text,                 -- ano-modelo ou ciclo de referência (ex.: "2027", "PBEV 2026")
  consulted_on date not null,
  status text not null default 'confirmado' check (status in ('confirmado', 'divergente')),
  is_current boolean not null default true,
  batch text not null,
  created_at timestamptz not null default now(),
  check (value_num is not null or value_text is not null)
);

create unique index version_specs_atual on public.version_specs (version_id, field) where is_current;

create index version_specs_batch on public.version_specs (batch);

comment on table public.version_specs is 'Dados técnicos por versão, um por linha, sempre com fonte (sources) e lote; o histórico fica (is_current=false).';

-- Tabela FIPE: referência de preço separada do preço sugerido pela montadora; uma linha por consulta (histórico preservado)
create table public.version_fipe (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on delete cascade,
  fipe_code text not null check (fipe_code ~ '^[0-9]{6}-[0-9]$'),
  fipe_brand text, fipe_model text,
  model_year integer,              -- ano-modelo da FIPE (32000 = zero km)
  fuel text,
  value integer,                   -- valor de referência em reais
  ref_month text not null check (ref_month ~ '^[0-9]{4}-[0-9]{2}$'),
  source_id text not null references public.sources(id),
  consulted_on date not null,
  match_note text,                 -- por que a correspondência é confiável
  is_current boolean not null default true,
  batch text not null,
  created_at timestamptz not null default now()
);

create index version_fipe_versao on public.version_fipe (version_id) where is_current;

comment on table public.version_fipe is 'Código e valor FIPE por versão, com mês de referência e fonte; não substitui o preço da montadora.';

-- Registro de alterações em campos já existentes de versions (potência, torque, câmbio...), para auditoria e reversão
create table public.spec_change_log (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on delete cascade,
  column_name text not null,
  old_value text, new_value text,
  source_id text references public.sources(id),
  batch text not null,
  changed_at timestamptz not null default now()
);

create index spec_change_log_batch on public.spec_change_log (batch);

-- monta versions.specs (o que o site lê) a partir dos dados atuais com fonte:
-- { "consumo": { "etanol_cidade_kml": {"v": 9.1, "u": "km/l", "s": "<source_id>"}, ... }, ... }
create or replace function public.refresh_version_specs(p_version_ids text[] default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  with dados as (
    select s.version_id, split_part(s.field, '.', 1) grupo, split_part(s.field, '.', 2) campo,
           jsonb_strip_nulls(jsonb_build_object('v', coalesce(to_jsonb(s.value_num), to_jsonb(s.value_text)), 'u', s.unit, 's', s.source_id, 'r', s.ref_period)) val
    from public.version_specs s
    where s.is_current and (p_version_ids is null or s.version_id = any(p_version_ids))
  ), grupos as (
    select version_id, grupo, jsonb_object_agg(campo, val) obj from dados group by version_id, grupo
  ), tudo as (
    select version_id, jsonb_object_agg(grupo, obj) specs from grupos group by version_id
  )
  update public.versions v set specs = t.specs
  from tudo t where v.id = t.version_id;
  get diagnostics n = row_count;
  return n;
end $$;

-- ============================================================
-- 20261106231000_ingestao_fichas.sql
-- ============================================================
-- Gravação em lote de dados técnicos (version_specs), protegida por token de uso temporário (import_tokens guarda só o hash).
-- Cada linha nova substitui a atual do mesmo campo, que fica no histórico (is_current = false). Nada é apagado.
create or replace function public.ingest_version_specs(p_token text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if not exists (select 1 from public.import_tokens t
                 where t.token_sha256 = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and t.expires_at > now()) then
    raise exception 'token inválido ou vencido';
  end if;
  create temp table _novos on commit drop as
    select * from jsonb_to_recordset(p_rows) as x(version_id text, field text, value_num numeric, value_text text, unit text,
      source_id text, source_detail text, ref_period text, consulted_on date, status text, batch text);
  update public.version_specs s set is_current = false
    from _novos r where s.version_id = r.version_id and s.field = r.field and s.is_current;
  insert into public.version_specs (version_id, field, value_num, value_text, unit, source_id, source_detail, ref_period, consulted_on, status, batch)
    select version_id, field, value_num, value_text, unit, source_id, source_detail, ref_period, consulted_on, coalesce(status, 'confirmado'), batch from _novos;
  get diagnostics n = row_count;
  return n;
end $$;

-- desfaz um lote sem apagar nada: as linhas dele deixam de valer e a anterior de cada campo volta a valer
create or replace function public.undo_spec_batch(p_batch text)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  create temp table _lote on commit drop as
    select id, version_id, field from public.version_specs where batch = p_batch and is_current;
  update public.version_specs s set is_current = false from _lote l where s.id = l.id;
  get diagnostics n = row_count;
  update public.version_specs s set is_current = true
    from (select distinct on (s2.version_id, s2.field) s2.id
          from public.version_specs s2 join _lote l on l.version_id = s2.version_id and l.field = s2.field
          where s2.batch <> p_batch
          order by s2.version_id, s2.field, s2.created_at desc) ult
    where s.id = ult.id;
  return n;
end $$;

-- ============================================================
-- 20261107000000_ingestao_fontes.sql
-- ============================================================
-- Cadastro em lote das fontes (URL exata, nome, data da consulta) usadas nas fichas técnicas, com o mesmo token temporário.
-- Só insere fontes novas; uma fonte já cadastrada não é alterada.
create or replace function public.ingest_sources(p_token text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if not exists (select 1 from public.import_tokens t
                 where t.token_sha256 = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and t.expires_at > now()) then
    raise exception 'token inválido ou vencido';
  end if;
  insert into public.sources (id, name, url, type, consulted_at, raw)
    select x.id, x.name, x.url, x.type, x.consulted_at, coalesce(x.raw, '{}'::jsonb)
    from jsonb_to_recordset(p_rows) as x(id text, name text, url text, type text, consulted_at date, raw jsonb)
  on conflict (id) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- ============================================================
-- 20261107010000_colunas_com_fonte.sql
-- ============================================================
-- Preenche ou corrige colunas principais das versões (potência, torque, cilindrada, câmbio, tração e o texto do motor) a partir de uma fonte
-- cadastrada, mantendo iguais as três cópias que o site usa (coluna, raw.powertrain e catalog_row) e registrando cada troca
-- em spec_change_log (valor antigo, novo, fonte e lote), para conferência e reversão.
create or replace function public.apply_version_columns(p_token text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0; antigo text;
begin
  if not exists (select 1 from public.import_tokens t
                 where t.token_sha256 = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and t.expires_at > now()) then
    raise exception 'token inválido ou vencido';
  end if;
  for r in select * from jsonb_to_recordset(p_rows) as x(version_id text, column_name text, new_value text, source_id text, batch text) loop
    if r.column_name not in ('power_cv', 'torque_kgfm', 'displacement_l', 'transmission', 'drive', 'engine_desc') then
      raise exception 'coluna não permitida: %', r.column_name;
    end if;
    if not exists (select 1 from public.sources s where s.id = r.source_id) then raise exception 'fonte inexistente: %', r.source_id; end if;
    execute format('select (%I)::text from public.versions where id = $1', r.column_name) into antigo using r.version_id;
    if antigo is not distinct from r.new_value then continue; end if;
    if r.column_name in ('power_cv') then
      update public.versions v set power_cv = r.new_value::numeric,
        raw = jsonb_set(v.raw, '{powertrain,power_cv}', to_jsonb(r.new_value::numeric), true),
        catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{cv}', to_jsonb(r.new_value::numeric), true) end
      where v.id = r.version_id;
    elsif r.column_name = 'torque_kgfm' then
      update public.versions v set torque_kgfm = r.new_value::numeric,
        raw = jsonb_set(v.raw, '{powertrain,torque_kgfm}', to_jsonb(r.new_value::numeric), true) where v.id = r.version_id;
    elsif r.column_name = 'displacement_l' then
      update public.versions v set displacement_l = r.new_value::numeric,
        raw = jsonb_set(v.raw, '{powertrain,displacement_l}', to_jsonb(r.new_value::numeric), true) where v.id = r.version_id;
    elsif r.column_name = 'transmission' then
      update public.versions v set transmission = r.new_value,
        raw = jsonb_set(v.raw, '{powertrain,transmission}', to_jsonb(r.new_value), true),
        catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{t}', to_jsonb(r.new_value), true) end
      where v.id = r.version_id;
    elsif r.column_name = 'engine_desc' then
      update public.versions v set engine_desc = r.new_value,
        raw = jsonb_set(v.raw, '{powertrain,engine_desc}', to_jsonb(r.new_value), true),
        catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{e}', to_jsonb(r.new_value), true) end
      where v.id = r.version_id;
    else
      update public.versions v set drive = r.new_value,
        raw = jsonb_set(v.raw, '{powertrain,drive}', to_jsonb(r.new_value), true) where v.id = r.version_id;
    end if;
    insert into public.spec_change_log (version_id, column_name, old_value, new_value, source_id, batch)
      values (r.version_id, r.column_name, antigo, r.new_value, r.source_id, r.batch);
    n := n + 1;
  end loop;
  return n;
end $$;

-- ============================================================
-- 20261107020000_refresh_fichas_vazias.sql
-- ============================================================
-- refresh_version_specs também esvazia a ficha (versions.specs = {}) das versões pedidas que ficaram sem nenhum dado atual
-- (ex.: depois de desfazer um lote ou retirar dados de uma fonte). Sem lista, continua atualizando só quem tem dado.
create or replace function public.refresh_version_specs(p_version_ids text[] default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  with dados as (
    select s.version_id, split_part(s.field, '.', 1) grupo, split_part(s.field, '.', 2) campo,
           jsonb_strip_nulls(jsonb_build_object('v', coalesce(to_jsonb(s.value_num), to_jsonb(s.value_text)), 'u', s.unit, 's', s.source_id, 'r', s.ref_period)) val
    from public.version_specs s
    where s.is_current and (p_version_ids is null or s.version_id = any(p_version_ids))
  ), grupos as (
    select version_id, grupo, jsonb_object_agg(campo, val) obj from dados group by version_id, grupo
  ), tudo as (
    select version_id, jsonb_object_agg(grupo, obj) specs from grupos group by version_id
  )
  update public.versions v set specs = t.specs
  from tudo t where v.id = t.version_id;
  get diagnostics n = row_count;
  if p_version_ids is not null then
    update public.versions v set specs = '{}'::jsonb
    where v.id = any(p_version_ids) and v.specs <> '{}'::jsonb
      and not exists (select 1 from public.version_specs s where s.version_id = v.id and s.is_current);
  end if;
  return n;
end $$;

-- ============================================================
-- 20261107030000_avisos_preco.sql
-- ============================================================
-- Aviso de baixa de preço: quem salvou um carro recebe um e-mail quando o preço dele cai.
-- 1) quando o preço de uma versão salva por alguém baixa (mesmo tipo de preço), a mudança entra na fila;
-- 2) a função "avisos-preco" (Edge Function, chamada de hora em hora pelo pg_cron) junta a fila por pessoa,
--    manda um e-mail só com todos os carros dela que baixaram e marca o que foi enviado;
-- 3) cada pessoa liga/desliga nos Salvos, ou desliga pelo link do e-mail (sem precisar entrar na conta).

-- preferência de cada pessoa (sem linha = avisos ligados)
create table public.price_alert_prefs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default true,
  token uuid not null default gen_random_uuid() unique,   -- vai no link "desligar avisos" do e-mail
  updated_at timestamptz not null default now()
);

comment on table public.price_alert_prefs is 'Avisos de baixa de preço: ligado/desligado por pessoa e o código do link de descadastro.';

-- fila de baixas de preço (só o servidor mexe; o admin vê)
create table public.price_alert_queue (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  old_price integer not null,
  new_price integer not null,
  price_kind text,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);

create index price_alert_queue_pendentes on public.price_alert_queue (created_at) where processed_at is null;

-- registro do que foi enviado: um aviso por pessoa e por baixa, nunca repetido
create table public.price_alert_sent (
  id bigint generated always as identity primary key,
  queue_id bigint not null references public.price_alert_queue(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  sent_at timestamptz not null default now(),
  provider_id text,
  unique (queue_id, user_id)
);

-- entra na fila: preço novo menor que o anterior, os dois válidos, mesmo tipo (sugerido x FIPE não se compara),
-- versão à venda e salva por alguém
create or replace function public.enqueue_price_drop()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.price > 0 and new.price > 0 and new.price < old.price
     and new.price_kind is not distinct from old.price_kind
     and coalesce(new.catalog_row->>'st', 'on_sale') = 'on_sale'
     and exists (select 1 from public.garage g where g.version_id = new.id) then
    insert into public.price_alert_queue (version_id, old_price, new_price, price_kind) values (new.id, old.price, new.price, new.price_kind);
  end if;
  return new;
end $$;

create trigger versions_price_drop after update of price on public.versions
  for each row execute function public.enqueue_price_drop();

-- o que mandar agora: por pessoa e por versão, a baixa desde que ela salvou o carro, se o preço atual
-- ainda está abaixo do anterior e a pessoa não desligou os avisos. Uso só pelo servidor (service role).
create or replace function public.price_alert_batch()
returns table (user_id uuid, email text, nome text, token uuid, version_id text, carro text, url text,
               preco_antes integer, preco_agora integer, price_kind text, queue_ids bigint[])
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  -- quem vai receber ganha a linha de preferência (com o código do link de descadastro)
  insert into public.price_alert_prefs (user_id)
    select distinct g.user_id from public.price_alert_queue q join public.garage g on g.version_id = q.version_id
    where q.processed_at is null on conflict on constraint price_alert_prefs_pkey do nothing;
  return query
  with alvo as (
    select g.user_id, q.version_id, q.id queue_id, q.old_price, q.created_at, q.price_kind
    from public.price_alert_queue q join public.garage g on g.version_id = q.version_id and g.created_at < q.created_at
    where q.processed_at is null
      and not exists (select 1 from public.price_alert_sent s where s.queue_id = q.id and s.user_id = g.user_id)
  ), por_carro as (
    select a.user_id, a.version_id, (array_agg(a.old_price order by a.created_at))[1] preco_antes,
           array_agg(a.queue_id) queue_ids, max(a.price_kind) price_kind
    from alvo a group by a.user_id, a.version_id
  )
  select pc.user_id, u.email::text, coalesce(nullif(u.raw_user_meta_data->>'full_name', ''), nullif(u.raw_user_meta_data->>'name', ''), split_part(u.email, '@', 1))::text,
         pr.token, pc.version_id, trim(concat_ws(' ', v.brand, v.model, v.version))::text,
         ('https://autokan.com.br/carros/' || v.brand_id || '/' || substr(coalesce(v.catalog_row->>'m', v.model_id), length(v.brand_id) + 2))::text,
         pc.preco_antes, v.price::integer, pc.price_kind, pc.queue_ids
  from por_carro pc
  join auth.users u on u.id = pc.user_id and u.email is not null and u.email_confirmed_at is not null
  join public.price_alert_prefs pr on pr.user_id = pc.user_id and pr.enabled
  join public.versions v on v.id = pc.version_id
  where v.price > 0 and v.price < pc.preco_antes and coalesce(v.catalog_row->>'st', 'on_sale') = 'on_sale';
end $$;

-- fecha a fila: o que foi enviado fica registrado; baixas sem ninguém para avisar (ou que já voltaram ao preço antigo) saem da fila
create or replace function public.price_alert_done(p_sent jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  insert into public.price_alert_sent (queue_id, user_id, provider_id)
    select (x->>'queue_id')::bigint, (x->>'user_id')::uuid, x->>'provider_id' from jsonb_array_elements(coalesce(p_sent, '[]'::jsonb)) x
  on conflict (queue_id, user_id) do nothing;
  get diagnostics n = row_count;
  -- uma baixa sai da fila quando não há mais ninguém para avisar sobre ela
  update public.price_alert_queue q set processed_at = now()
  where q.processed_at is null and not exists (
    select 1 from public.garage g
    join auth.users u on u.id = g.user_id and u.email_confirmed_at is not null
    left join public.price_alert_prefs pr on pr.user_id = g.user_id
    join public.versions v on v.id = q.version_id
    where g.version_id = q.version_id and g.created_at < q.created_at and coalesce(pr.enabled, true)
      and v.price > 0 and v.price < q.old_price
      and not exists (select 1 from public.price_alert_sent s where s.queue_id = q.id and s.user_id = g.user_id));
  return n;
end $$;

-- link "desligar avisos" do e-mail: funciona sem login, só com o código daquela pessoa
create or replace function public.disable_price_alerts(p_token uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.price_alert_prefs set enabled = false, updated_at = now() where token = p_token;
  return found;
end $$;

-- ============================================================
-- 20261107050000_avisos_preco_ofertas.sql
-- ============================================================
-- Aviso de preço também para ofertas: uma mudança noticiada mais barata (public.price_changes, definitiva ou
-- promocional) entra na fila, e o preço "de agora" considera a oferta em vigor, como o site mostra.

-- preço que vale hoje: a oferta em vigor mais recente, senão o preço de tabela da versão
create or replace function public.effective_price(p_version_id text)
returns integer language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select pc.new_price from public.price_changes pc
      where pc.version_id = p_version_id and pc.change_type = 'promocional'
        and coalesce(pc.starts_on, pc.reported_on, current_date) <= current_date
        and (pc.ends_on is null or pc.ends_on >= current_date)
      order by coalesce(pc.starts_on, pc.reported_on) desc nulls last, pc.id desc limit 1),
    (select v.price from public.versions v where v.id = p_version_id))
$$;

-- mudança noticiada mais barata de uma versão salva por alguém entra na fila
create or replace function public.enqueue_price_change_drop()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.new_price < new.old_price and new.new_price > 0
     and exists (select 1 from public.garage g where g.version_id = new.version_id) then
    insert into public.price_alert_queue (version_id, old_price, new_price, price_kind)
      select new.version_id, new.old_price, new.new_price, v.price_kind from public.versions v where v.id = new.version_id;
  end if;
  return new;
end $$;

create trigger price_changes_drop after insert on public.price_changes
  for each row execute function public.enqueue_price_change_drop();

-- o lote e o fechamento da fila passam a comparar com o preço que vale hoje (com a oferta)
create or replace function public.price_alert_batch()
returns table (user_id uuid, email text, nome text, token uuid, version_id text, carro text, url text,
               preco_antes integer, preco_agora integer, price_kind text, queue_ids bigint[])
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  insert into public.price_alert_prefs (user_id)
    select distinct g.user_id from public.price_alert_queue q join public.garage g on g.version_id = q.version_id
    where q.processed_at is null on conflict on constraint price_alert_prefs_pkey do nothing;
  return query
  with alvo as (
    select g.user_id, q.version_id, q.id queue_id, q.old_price, q.created_at, q.price_kind
    from public.price_alert_queue q join public.garage g on g.version_id = q.version_id and g.created_at < q.created_at
    where q.processed_at is null
      and not exists (select 1 from public.price_alert_sent s where s.queue_id = q.id and s.user_id = g.user_id)
  ), por_carro as (
    select a.user_id, a.version_id, (array_agg(a.old_price order by a.created_at))[1] preco_antes,
           array_agg(a.queue_id) queue_ids, max(a.price_kind) price_kind
    from alvo a group by a.user_id, a.version_id
  )
  select pc.user_id, u.email::text, coalesce(nullif(u.raw_user_meta_data->>'full_name', ''), nullif(u.raw_user_meta_data->>'name', ''), split_part(u.email, '@', 1))::text,
         pr.token, pc.version_id, trim(concat_ws(' ', v.brand, v.model, v.version))::text,
         ('https://autokan.com.br/carros/' || v.brand_id || '/' || substr(coalesce(v.catalog_row->>'m', v.model_id), length(v.brand_id) + 2))::text,
         pc.preco_antes, public.effective_price(v.id), pc.price_kind, pc.queue_ids
  from por_carro pc
  join auth.users u on u.id = pc.user_id and u.email is not null and u.email_confirmed_at is not null
  join public.price_alert_prefs pr on pr.user_id = pc.user_id and pr.enabled
  join public.versions v on v.id = pc.version_id
  where public.effective_price(v.id) > 0 and public.effective_price(v.id) < pc.preco_antes and coalesce(v.catalog_row->>'st', 'on_sale') = 'on_sale';
end $$;

create or replace function public.price_alert_done(p_sent jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  insert into public.price_alert_sent (queue_id, user_id, provider_id)
    select (x->>'queue_id')::bigint, (x->>'user_id')::uuid, x->>'provider_id' from jsonb_array_elements(coalesce(p_sent, '[]'::jsonb)) x
  on conflict (queue_id, user_id) do nothing;
  get diagnostics n = row_count;
  update public.price_alert_queue q set processed_at = now()
  where q.processed_at is null and not exists (
    select 1 from public.garage g
    join auth.users u on u.id = g.user_id and u.email_confirmed_at is not null
    left join public.price_alert_prefs pr on pr.user_id = g.user_id
    where g.version_id = q.version_id and g.created_at < q.created_at and coalesce(pr.enabled, true)
      and public.effective_price(q.version_id) > 0 and public.effective_price(q.version_id) < q.old_price
      and not exists (select 1 from public.price_alert_sent s where s.queue_id = q.id and s.user_id = g.user_id));
  return n;
end $$;

-- ============================================================
-- 20261107060000_pendencias_cadastro.sql
-- ============================================================
-- Pendências de cadastro: decisões que a auditoria da base (nov/2026) deixou para o dono do site, como ano-modelo,
-- nome da versão, combustível, câmbio, potência, texto do motor e versões que podem ter saído de linha.
-- O painel (admin.html) mostra cada uma com o que está no cadastro e o que diz a fonte oficial. Um clique aplica a
-- proposta (ou outro valor digitado) ou mantém como está. Aplicar muda as três cópias da versão (a coluna, o raw e o
-- catalog_row, que a página inicial lê) e registra a troca em spec_change_log. "Desfazer" volta ao valor de antes.

create table public.catalog_issues (
  id bigint generated always as identity primary key,
  version_id text not null references public.versions(id) on update cascade on delete cascade,
  kind text not null check (kind in ('ano', 'nome', 'combustivel', 'cambio', 'potencia', 'motor', 'fora_de_linha')),
  field text not null check (field in ('model_year', 'version', 'fuel', 'transmission', 'power_cv', 'engine_desc', 'status')),
  current_value text,           -- o que estava no cadastro quando a pendência foi aberta
  proposed_value text,          -- o que a fonte oficial indica (vazio: as fontes não batem e a pessoa decide)
  detail text not null,         -- o que a fonte diz
  source_url text,
  batch text not null default 'auditoria-2026-11',
  status text not null default 'aberta' check (status in ('aberta', 'aplicada', 'mantida')),
  applied_value text,
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (version_id, field, batch)
);

comment on table public.catalog_issues is 'Pendências de cadastro para o admin decidir no painel (aplicar o que diz a fonte oficial ou manter).';

create index catalog_issues_abertas on public.catalog_issues (kind) where status = 'aberta';

-- troca um campo da versão nas três cópias e registra no histórico; devolve o valor antigo (uso interno)
create or replace function public.set_version_field(p_version_id text, p_field text, p_value text)
returns text language plpgsql security definer set search_path = '' as $$
declare antigo text; j jsonb;
begin
  if p_field not in ('model_year', 'version', 'fuel', 'transmission', 'power_cv', 'engine_desc', 'status') then
    raise exception 'campo não permitido: %', p_field;
  end if;
  if not exists (select 1 from public.versions where id = p_version_id) then raise exception 'versão não encontrada: %', p_version_id; end if;
  execute format('select (%I)::text from public.versions where id = $1', p_field) into antigo using p_version_id;
  if antigo is not distinct from p_value then return antigo; end if;
  if p_field = 'model_year' then
    if p_value is not null and p_value !~ '^(19|20)[0-9]{2}$' then raise exception 'ano inválido: %', p_value; end if;
    j := coalesce(to_jsonb(p_value::int), 'null'::jsonb);
    update public.versions v set model_year = p_value::int, raw = jsonb_set(coalesce(v.raw, '{}'), '{model_year}', j, true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{y}', j, true) end, updated_at = now()
    where v.id = p_version_id;
  elsif p_field = 'version' then
    if coalesce(trim(p_value), '') = '' then raise exception 'o nome da versão não pode ficar vazio'; end if;
    update public.versions v set version = trim(p_value),
      raw = jsonb_set(jsonb_set(coalesce(v.raw, '{}'), '{version}', to_jsonb(trim(p_value)), true), '{display_name}', to_jsonb(trim(concat_ws(' ', v.brand, v.model, trim(p_value)))), true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{v}', to_jsonb(trim(p_value)), true) end, updated_at = now()
    where v.id = p_version_id;
  elsif p_field = 'fuel' then
    if p_value not in ('Flex', 'Gasolina', 'Etanol', 'Diesel', 'Elétrico', 'Híbrido', 'Híbrido plug-in') then raise exception 'combustível inválido: %', p_value; end if;
    update public.versions v set fuel = p_value, raw = jsonb_set(coalesce(v.raw, '{}'), '{powertrain,fuel}', to_jsonb(p_value), true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{f}', to_jsonb(p_value), true) end, updated_at = now()
    where v.id = p_version_id;
  elsif p_field = 'transmission' then
    if coalesce(trim(p_value), '') = '' then raise exception 'o câmbio não pode ficar vazio'; end if;
    update public.versions v set transmission = trim(p_value), raw = jsonb_set(coalesce(v.raw, '{}'), '{powertrain,transmission}', to_jsonb(trim(p_value)), true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{t}', to_jsonb(trim(p_value)), true) end, updated_at = now()
    where v.id = p_version_id;
  elsif p_field = 'power_cv' then
    if p_value is not null and p_value !~ '^[0-9]{2,4}([.,][0-9])?$' then raise exception 'potência inválida: %', p_value; end if;
    j := coalesce(to_jsonb(replace(p_value, ',', '.')::numeric), 'null'::jsonb);
    update public.versions v set power_cv = replace(p_value, ',', '.')::numeric, raw = jsonb_set(coalesce(v.raw, '{}'), '{powertrain,power_cv}', j, true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{cv}', j, true) end, updated_at = now()
    where v.id = p_version_id;
  elsif p_field = 'engine_desc' then
    if coalesce(trim(p_value), '') = '' then raise exception 'o texto do motor não pode ficar vazio'; end if;
    update public.versions v set engine_desc = trim(p_value), raw = jsonb_set(coalesce(v.raw, '{}'), '{powertrain,engine_desc}', to_jsonb(trim(p_value)), true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{e}', to_jsonb(trim(p_value)), true) end, updated_at = now()
    where v.id = p_version_id;
  else
    if p_value not in ('on_sale', 'pre_order', 'announced', 'discontinued') then raise exception 'situação inválida: %', p_value; end if;
    update public.versions v set status = p_value, raw = jsonb_set(coalesce(v.raw, '{}'), '{status}', to_jsonb(p_value), true),
      catalog_row = case when v.catalog_row is null then null else jsonb_set(v.catalog_row, '{st}', to_jsonb(p_value), true) end, updated_at = now()
    where v.id = p_version_id;
  end if;
  insert into public.spec_change_log (version_id, column_name, old_value, new_value, source_id, batch)
    values (p_version_id, p_field, antigo, p_value, null, 'pendencias-painel');
  return antigo;
end $$;

-- o botão do painel: aplicar (a proposta ou o valor digitado), manter como está, ou desfazer/reabrir
create or replace function public.resolve_catalog_issue(p_id bigint, p_acao text, p_valor text default null)
returns public.catalog_issues language plpgsql security definer set search_path = '' as $$
declare p public.catalog_issues; valor text;
begin
  if not (select public.is_admin()) then raise exception 'só para admin'; end if;
  select * into p from public.catalog_issues where id = p_id for update;
  if not found then raise exception 'pendência não encontrada'; end if;
  if p_acao = 'aplicar' then
    if p.status <> 'aberta' then raise exception 'esta pendência já foi resolvida'; end if;
    valor := nullif(trim(coalesce(p_valor, p.proposed_value, '')), '');
    if valor is null then raise exception 'informe o valor'; end if;
    perform public.set_version_field(p.version_id, p.field, valor);
    update public.catalog_issues set status = 'aplicada', applied_value = valor, resolved_at = now(), resolved_by = auth.uid() where id = p_id returning * into p;
  elsif p_acao = 'manter' then
    if p.status <> 'aberta' then raise exception 'esta pendência já foi resolvida'; end if;
    update public.catalog_issues set status = 'mantida', applied_value = null, resolved_at = now(), resolved_by = auth.uid() where id = p_id returning * into p;
  elsif p_acao = 'reabrir' then
    if p.status = 'aplicada' then perform public.set_version_field(p.version_id, p.field, p.current_value); end if;
    update public.catalog_issues set status = 'aberta', applied_value = null, resolved_at = null, resolved_by = null where id = p_id returning * into p;
  else
    raise exception 'ação inválida: %', p_acao;
  end if;
  return p;
end $$;

-- ============================================================
-- 20261107070000_online_por_minuto.sql
-- ============================================================
-- Histórico de pessoas online ao mesmo tempo, para o painel mostrar os picos.
-- A cada minuto o banco anota quantas visitas deram sinal nos últimos 90 segundos (a mesma conta do "Online agora").
-- Antes desse registro existir, o número é estimado pelo início e pelo fim de cada visita (marcado como estimado:
-- pode contar a mais quem deixou a aba aberta em segundo plano).

create table public.site_online_log (
  minuto timestamptz primary key,
  online integer not null,
  estimado boolean not null default false
);

comment on table public.site_online_log is 'Pessoas online (sinal nos últimos 90 s) a cada minuto; o painel mostra o pico de cada intervalo.';

create or replace function public.log_online()
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.site_online_log (minuto, online)
    select date_trunc('minute', now()), count(*)::int from public.site_sessions s where s.last_seen > now() - interval '90 seconds'
  on conflict (minuto) do update set online = greatest(public.site_online_log.online, excluded.online), estimado = false;
end $$;

-- painel: pico, média e o minuto do pico em cada intervalo (10 min nas últimas 24 h, 1 h em até 7 dias, 1 dia acima disso)
create or replace function public.admin_online_history(p_horas integer default 24)
returns table (inicio timestamptz, pico integer, media numeric, momento timestamptz, estimado boolean)
language plpgsql stable security definer set search_path = '' as $$
declare passo interval; desde timestamptz;
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  p_horas := least(greatest(coalesce(p_horas, 24), 1), 24 * 400);
  passo := case when p_horas <= 24 then interval '10 minutes' when p_horas <= 24 * 7 then interval '1 hour' else interval '1 day' end;
  if passo = interval '1 day' then
    desde := (date_trunc('day', now() at time zone 'America/Sao_Paulo') - (p_horas / 24 - 1) * interval '1 day') at time zone 'America/Sao_Paulo';
  else
    desde := date_bin(passo, now() - make_interval(hours => p_horas), timestamptz '2000-01-01 00:00:00+00') + passo;
  end if;
  return query
  with b as (select g as ini from generate_series(desde, now(), passo) g)
  select b.ini, coalesce(max(l.online), 0)::int, round(coalesce(avg(l.online), 0), 2),
    (select l2.minuto from public.site_online_log l2 where l2.minuto >= b.ini and l2.minuto < b.ini + passo order by l2.online desc, l2.minuto desc limit 1),
    coalesce(bool_or(l.estimado), false)
  from b left join public.site_online_log l on l.minuto >= b.ini and l.minuto < b.ini + passo
  group by b.ini order by b.ini;
end $$;

-- ============================================================
-- 20261107080000_acoes_paginadas.sql
-- ============================================================
-- Painel: "Últimas ações" com páginas (10 de cada vez, "ver mais" e "ver todas"). Só leitura, só para o admin.
create or replace function public.admin_events(p_limit integer default 10, p_offset integer default 0)
returns table (created_at timestamptz, type text, path text, car text, price_band integer, visitor_id uuid, user_email text, device text, total bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query
  select e.created_at, e.type, e.path,
         coalesce(v.display_name, v.brand || ' ' || v.model || ' ' || v.version),
         e.price_band, e.visitor_id, u.email::text, s.device,
         (select count(*) from public.site_events)
    from public.site_events e
    left join public.versions v on v.id = e.version_id
    left join auth.users u on u.id = e.user_id
    left join public.site_sessions s on s.id = e.session_id
   order by e.created_at desc
   limit least(greatest(coalesce(p_limit, 10), 1), 2000) offset greatest(coalesce(p_offset, 0), 0);
end $$;

-- ============================================================
-- 20261107090000_sem_visitas_do_dono.sql
-- ============================================================
-- As visitas do dono não entram nos números: quem está logado como admin não gera visita nem ação, em qualquer aparelho.
-- (O site também desliga a medição no navegador onde o admin entrou, e ignora robôs e testes automáticos.)
create or replace function public.track_ping(p_session uuid, p_visitor uuid, p_info jsonb DEFAULT '{}'::jsonb)
 returns void language plpgsql security definer set search_path to '' as $function$
declare
  v_ref text := left(nullif(p_info->>'referrer',''), 500);
begin
  if p_session is null or p_visitor is null then return; end if;
  if public.is_admin() then return; end if;  -- visita do dono não conta
  if pg_column_size(p_info) > 4000 then p_info := '{}'::jsonb; end if;

  insert into public.site_sessions as s (
    id, visitor_id, user_id, current_path, landing_path, referrer, ref_domain,
    utm_source, utm_medium, utm_campaign, device, browser, os, screen_w, language, timezone, is_new_visitor)
  values (
    p_session, p_visitor, (select auth.uid()),
    left(p_info->>'path',300), left(p_info->>'path',300), v_ref,
    lower(substring(v_ref from '^https?://(?:www\.)?([^/:?#]+)')),
    left(p_info->>'utm_source',100), left(p_info->>'utm_medium',100), left(p_info->>'utm_campaign',100),
    left(p_info->>'device',20), left(p_info->>'browser',30), left(p_info->>'os',30),
    case when (p_info->>'screen_w') ~ '^\d{1,5}$' then (p_info->>'screen_w')::int end,
    left(p_info->>'language',20), left(p_info->>'timezone',60),
    not exists (select 1 from public.site_sessions x where x.visitor_id = p_visitor))
  on conflict (id) do update set
    last_seen    = now(),
    user_id      = coalesce((select auth.uid()), s.user_id),
    current_path = coalesce(left(excluded.current_path,300), s.current_path)
  where s.visitor_id = p_visitor;   -- impede sequestrar a sessão de outro
end $function$;

create or replace function public.track_event(p_session uuid, p_visitor uuid, p_type text, p_path text DEFAULT NULL::text, p_version_id text DEFAULT NULL::text, p_model_id text DEFAULT NULL::text, p_price_band integer DEFAULT NULL::integer, p_meta jsonb DEFAULT '{}'::jsonb)
 returns void language plpgsql security definer set search_path to '' as $function$
declare v_recent int;
begin
  if p_session is null or p_visitor is null or p_type is null then return; end if;
  if public.is_admin() then return; end if;  -- ação do dono não conta
  if not exists (select 1 from public.site_sessions s where s.id = p_session and s.visitor_id = p_visitor) then
    perform public.track_ping(p_session, p_visitor, jsonb_build_object('path', p_path));
  end if;

  -- limite anti-abuso: 120 eventos por minuto por sessão
  select count(*) into v_recent from public.site_events e
   where e.session_id = p_session and e.created_at > now() - interval '1 minute';
  if v_recent >= 120 then return; end if;

  if p_meta is null or pg_column_size(p_meta) > 2000 then p_meta := '{}'::jsonb; end if;

  insert into public.site_events(session_id, visitor_id, user_id, type, path, version_id, model_id, price_band, meta)
  values (p_session, p_visitor, (select auth.uid()), p_type, left(p_path,300),
          left(p_version_id,120), left(p_model_id,120), p_price_band, p_meta);

  update public.site_sessions s set
    last_seen   = now(),
    events      = s.events + 1,
    page_views  = s.page_views + case when p_type = 'page_view' then 1 else 0 end,
    current_path= coalesce(left(p_path,300), s.current_path),
    user_id     = coalesce((select auth.uid()), s.user_id)
  where s.id = p_session;
exception when check_violation then
  return; -- tipo de evento desconhecido: ignora sem quebrar o site
end $function$;

-- ============================================================
-- 20261107100000_alteracoes_automaticas.sql
-- ============================================================
-- Alterações automáticas: preços, ofertas e ajustes que o Claude (tarefas agendadas) e o sistema fazem sozinhos.
-- O dono do site combinou (07/11/2026): notícias de preço e promoção entram sem pedir licença; carro novo (modelo que
-- ainda não existe no site, ou item do radar do tipo "novo_carro") continua esperando a aprovação dele, porque precisa
-- da arte. Tudo o que muda fica registrado em public.auto_changes, que o painel mostra em "Alterações automáticas".
-- Oferta com prazo termina sozinha: todo dia, logo depois da meia-noite, o preço volta ao normal (encerra_ofertas).

-- 1) histórico
create table public.auto_changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null default 'claude' check (actor in ('claude', 'sistema', 'admin')),
  kind text not null,          -- preco, oferta, fim_oferta, nova_versao, situacao, atualizacao, cadastro, radar
  brand text, model text, model_id text, version_id text,
  title text not null,
  detail text,
  old_value text, new_value text,
  source_name text, source_url text,
  ref jsonb not null default '{}'::jsonb
);

comment on table public.auto_changes is 'O que foi mudado sozinho no site (Claude e sistema), para o dono acompanhar no painel.';

create index auto_changes_at on public.auto_changes (at desc);

-- oferta encerrada (o preço já voltou ao normal ou não precisava voltar)
alter table public.price_changes add column if not exists encerrada_em timestamptz;

-- 2) ajudantes
create or replace function public.reais_txt(n numeric) returns text language sql immutable set search_path = '' as $$
  select case when n is null then null else 'R$ ' || replace(to_char(round(n), 'FM999,999,999,999'), ',', '.') end $$;

-- junta dois documentos JSON por dentro (como o deepMerge do site): o segundo vence, objetos se misturam
create or replace function public.jsonb_merge_fundo(a jsonb, b jsonb) returns jsonb language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(a) = 'object' and jsonb_typeof(b) = 'object' then
    coalesce((select jsonb_object_agg(k, case when jsonb_typeof(a -> k) = 'object' and jsonb_typeof(b -> k) = 'object' then public.jsonb_merge_fundo(a -> k, b -> k)
                                              when b ? k then b -> k else a -> k end)
              from (select jsonb_object_keys(a) as k union select jsonb_object_keys(b)) ks), '{}'::jsonb)
  else b end $$;

create or replace function public.log_auto_change(p_actor text, p_kind text, p_version_id text, p_model_id text, p_title text, p_detail text,
  p_old text default null, p_new text default null, p_source_name text default null, p_source_url text default null, p_ref jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  select brand, model into v from public.versions where id = p_version_id;
  insert into public.auto_changes (actor, kind, brand, model, model_id, version_id, title, detail, old_value, new_value, source_name, source_url, ref)
  values (coalesce(p_actor, 'claude'), p_kind, v.brand, v.model, coalesce(p_model_id, (select model_id from public.versions where id = p_version_id)), p_version_id,
          p_title, p_detail, p_old, p_new, p_source_name, p_source_url, coalesce(p_ref, '{}'::jsonb));
end $$;

-- faixa de preço do modelo (as versões à venda)
create or replace function public.atualiza_faixa_modelo(p_model_id text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.models m set price_min = s.mn, price_max = s.mx,
    raw = coalesce(m.raw, '{}'::jsonb) || jsonb_build_object('price_min', s.mn, 'price_max', s.mx, 'versions', s.ids, 'updated_at', to_char(now() at time zone 'America/Sao_Paulo', 'YYYY-MM-DD'))
  from (select min(price) filter (where status = 'on_sale' and price > 0) mn, max(price) filter (where status = 'on_sale' and price > 0) mx,
               coalesce(jsonb_agg(id order by id), '[]'::jsonb) ids
        from public.versions where model_id = p_model_id) s
  where m.id = p_model_id;
end $$;

-- 3) aplica um item do radar no banco, como o botão "Adicionar ao banco" do site.
-- Carro novo (modelo que não existe ou item "novo_carro") só pelo admin. p_versoes limita a quais versões do pacote aplicar.
create or replace function public.apply_radar_item(p_id text, p_versoes text[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  it public.radar_items; a jsonb; mid text; bid text; v jsonb; x public.versions; d jsonb; op jsonb; np jsonb;
  hoje date := (now() at time zone 'America/Sao_Paulo')::date; hoje_txt text;
  actor text; nota text; antigo int; novo int; m text[]; fim date; tipo text; cat jsonb; logs text[] := '{}'; aplicadas text[] := '{}';
  nome text; mudou_preco boolean; marca text; modelo text; corpo text; existe boolean;
begin
  if (select auth.uid()) is not null and not public.is_admin() then raise exception 'só para admin'; end if;
  actor := case when (select auth.uid()) is not null then 'admin' else 'claude' end;
  hoje_txt := to_char(hoje, 'YYYY-MM-DD');
  select * into it from public.radar_items where id = p_id for update;
  if not found then raise exception 'item do radar não encontrado: %', p_id; end if;
  if it.status <> 'novo' then raise exception 'item já resolvido (%): %', it.status, p_id; end if;
  a := it.add_payload;
  if a is null or jsonb_typeof(a -> 'versions') <> 'array' then raise exception 'item sem pacote para aplicar: %', p_id; end if;
  mid := a ->> 'model_id'; bid := coalesce(a ->> 'brand_id', split_part(mid, '-', 1));
  if mid is null or mid !~ '^[a-z0-9][a-z0-9-]{1,120}$' or bid !~ '^[a-z0-9][a-z0-9-]{1,120}$' then raise exception 'pacote sem modelo ou marca válidos: %', p_id; end if;
  if actor <> 'admin' and (it.kind = 'novo_carro' or not exists (select 1 from public.models where id = mid)) then
    raise exception 'carro novo (%): precisa da aprovação do dono do site', mid;
  end if;
  select coalesce(b.name, a ->> 'brand_name', it.brand) into marca from public.brands b where b.id = bid;
  marca := coalesce(marca, a ->> 'brand_name', it.brand);
  select coalesce(a -> 'model' ->> 'name', mo.name, it.model), coalesce(a -> 'model' ->> 'body', mo.body) into modelo, corpo from public.models mo where mo.id = mid;
  modelo := coalesce(modelo, a -> 'model' ->> 'name', it.model);

  for v in select * from jsonb_array_elements(a -> 'versions') loop
    if coalesce(v ->> 'id', '') !~ '^[a-z0-9][a-z0-9-]{1,120}$' then continue; end if;
    if p_versoes is not null and not (v ->> 'id' = any(p_versoes)) then continue; end if;
    select * into x from public.versions where id = v ->> 'id';
    existe := found;
    np := coalesce(v -> 'price', '{}'::jsonb);
    novo := case when jsonb_typeof(np -> 'value') = 'number' then (np ->> 'value')::numeric::int end;
    if existe then
      if x.model_id <> mid then raise exception 'a versão % é de outro modelo (%)', x.id, x.model_id; end if;
      op := coalesce(x.raw -> 'price', '{}'::jsonb) || jsonb_build_object('value', x.price, 'kind', x.price_kind, 'ref_month', x.price_ref_month);
      d := public.jsonb_merge_fundo(coalesce(x.raw, '{}'::jsonb), v - 'id');
      mudou_preco := novo is not null and novo is distinct from x.price;
      if mudou_preco and x.price is not null then
        d := jsonb_set(d, '{price_history}', coalesce(case when jsonb_typeof(x.raw -> 'price_history') = 'array' then x.raw -> 'price_history' end, '[]'::jsonb)
             || jsonb_build_array(jsonb_build_object('value', x.price, 'kind', x.price_kind, 'ref_month', x.price_ref_month, 'until', hoje_txt)));
      end if;
      d := d || jsonb_build_object('id', x.id, 'brand_id', x.brand_id, 'model_id', x.model_id, 'updated_at', hoje_txt, 'radar', it.id);
      cat := '{}'::jsonb;
      if v ? 'price' then cat := cat || jsonb_build_object('p', d -> 'price' -> 'value', 'pk', d -> 'price' -> 'kind'); end if;
      if v ? 'status' then cat := cat || jsonb_build_object('st', d -> 'status'); end if;
      if v ? 'version' then cat := cat || jsonb_build_object('v', d -> 'version'); end if;
      if v ? 'model_year' then cat := cat || jsonb_build_object('y', d -> 'model_year'); end if;
      if v ? 'highlights' then cat := cat || jsonb_build_object('k', d -> 'highlights'); end if;
      if v -> 'powertrain' ? 'fuel' then cat := cat || jsonb_build_object('f', d -> 'powertrain' -> 'fuel'); end if;
      if v -> 'powertrain' ? 'propulsion' then cat := cat || jsonb_build_object('pr', d -> 'powertrain' -> 'propulsion'); end if;
      if v -> 'powertrain' ? 'transmission' then cat := cat || jsonb_build_object('t', d -> 'powertrain' -> 'transmission'); end if;
      if v -> 'powertrain' ? 'power_cv' then cat := cat || jsonb_build_object('cv', d -> 'powertrain' -> 'power_cv'); end if;
      if v -> 'powertrain' ? 'engine_desc' then cat := cat || jsonb_build_object('e', d -> 'powertrain' -> 'engine_desc'); end if;
      update public.versions set
        raw = d,
        price = case when v ? 'price' and jsonb_typeof(d -> 'price' -> 'value') = 'number' then (d -> 'price' ->> 'value')::numeric::int else price end,
        price_kind = case when np ? 'kind' then d -> 'price' ->> 'kind' else price_kind end,
        price_ref_month = case when np ? 'ref_month' then d -> 'price' ->> 'ref_month' else price_ref_month end,
        price_promo = case when np ? 'promo' then d -> 'price' ->> 'promo' else price_promo end,
        status = case when v ? 'status' then d ->> 'status' else status end,
        version = case when v ? 'version' then d ->> 'version' else version end,
        model_year = case when v ? 'model_year' then (d ->> 'model_year')::int else model_year end,
        engine_desc = case when v -> 'powertrain' ? 'engine_desc' then d -> 'powertrain' ->> 'engine_desc' else engine_desc end,
        fuel = case when v -> 'powertrain' ? 'fuel' then d -> 'powertrain' ->> 'fuel' else fuel end,
        propulsion = case when v -> 'powertrain' ? 'propulsion' then d -> 'powertrain' ->> 'propulsion' else propulsion end,
        power_cv = case when v -> 'powertrain' ? 'power_cv' then (d -> 'powertrain' ->> 'power_cv')::numeric else power_cv end,
        torque_kgfm = case when v -> 'powertrain' ? 'torque_kgfm' then (d -> 'powertrain' ->> 'torque_kgfm')::numeric else torque_kgfm end,
        transmission = case when v -> 'powertrain' ? 'transmission' then d -> 'powertrain' ->> 'transmission' else transmission end,
        drive = case when v -> 'powertrain' ? 'drive' then d -> 'powertrain' ->> 'drive' else drive end,
        turbo = case when v -> 'powertrain' ? 'turbo' then (d -> 'powertrain' ->> 'turbo')::boolean else turbo end,
        highlights = case when jsonb_typeof(v -> 'highlights') = 'array' then array(select jsonb_array_elements_text(v -> 'highlights')) else highlights end,
        notes = case when v ? 'notes' then d ->> 'notes' else notes end,
        radar_item_id = it.id,
        catalog_row = case when catalog_row is null then null else catalog_row || cat || jsonb_build_object('rn', it.id, 'up', hoje_txt) end,
        updated_since = hoje
      where id = x.id;
      nome := trim(concat_ws(' ', x.brand, x.model, coalesce(d ->> 'version', x.version)));
      if mudou_preco then
        logs := logs || format('%s: preço %s → %s', coalesce(d ->> 'version', x.version), coalesce(public.reais_txt(x.price), 'sem preço'), public.reais_txt(novo));
      elsif v ? 'status' and (d ->> 'status') is distinct from x.status then
        logs := logs || format('%s: situação %s → %s', coalesce(d ->> 'version', x.version), x.status, d ->> 'status');
        perform public.log_auto_change(actor, 'situacao', x.id, mid, 'Situação: ' || nome, coalesce(it.summary, it.title), x.status, d ->> 'status', it.source, it.url, jsonb_build_object('radar', it.id));
      else
        logs := logs || format('%s: dados atualizados', coalesce(d ->> 'version', x.version));
        perform public.log_auto_change(actor, 'atualizacao', x.id, mid, 'Atualização: ' || nome, coalesce(it.summary, it.title), null, null, it.source, it.url, jsonb_build_object('radar', it.id));
      end if;
    else
      -- versão nova num modelo que já existe
      d := public.jsonb_merge_fundo(jsonb_build_object('schema', 1, 'brand_id', bid, 'model_id', mid, 'brand', marca, 'model', modelo, 'version', coalesce(v ->> 'version', ''),
             'display_name', trim(concat_ws(' ', marca, modelo, v ->> 'version')), 'model_year', null, 'status', 'on_sale', 'body', corpo,
             'origin', jsonb_build_object('brand_country', a ->> 'brand_country', 'manufactured_in', null, 'national', false),
             'price', jsonb_build_object('value', null, 'kind', null, 'ref_month', to_char(hoje, 'YYYY-MM'), 'validity', 'unknown', 'promo', null),
             'powertrain', jsonb_build_object('engine_desc', null, 'fuel', null, 'propulsion', null, 'power_cv', null, 'torque_kgfm', null, 'turbo', null, 'transmission', null, 'drive', null),
             'highlights', '[]'::jsonb, 'specs', '{}'::jsonb, 'images', '[]'::jsonb, 'sources', '[]'::jsonb, 'notes', '', 'created_at', hoje_txt, 'quality', jsonb_build_object('confidence', 'imprensa')), v - 'id')
           || jsonb_build_object('id', v ->> 'id', 'brand_id', bid, 'model_id', mid, 'updated_at', hoje_txt, 'radar', it.id);
      insert into public.versions (id, brand_id, model_id, brand, model, version, display_name, model_year, status, body, price, price_kind, price_ref_month, price_promo, price_validity,
        engine_desc, fuel, propulsion, power_cv, torque_kgfm, transmission, drive, turbo, brand_country, national, highlights, quality, notes, radar_item_id, raw, catalog_row, new_since)
      values (d ->> 'id', bid, mid, marca, modelo, coalesce(d ->> 'version', ''), d ->> 'display_name', (d ->> 'model_year')::int, coalesce(d ->> 'status', 'on_sale'), d ->> 'body',
        case when jsonb_typeof(d -> 'price' -> 'value') = 'number' then (d -> 'price' ->> 'value')::numeric::int end, d -> 'price' ->> 'kind', d -> 'price' ->> 'ref_month', d -> 'price' ->> 'promo', d -> 'price' ->> 'validity',
        d -> 'powertrain' ->> 'engine_desc', d -> 'powertrain' ->> 'fuel', d -> 'powertrain' ->> 'propulsion', (d -> 'powertrain' ->> 'power_cv')::numeric, (d -> 'powertrain' ->> 'torque_kgfm')::numeric,
        d -> 'powertrain' ->> 'transmission', d -> 'powertrain' ->> 'drive', (d -> 'powertrain' ->> 'turbo')::boolean, d -> 'origin' ->> 'brand_country', false,
        coalesce(array(select jsonb_array_elements_text(case when jsonb_typeof(d -> 'highlights') = 'array' then d -> 'highlights' else '[]'::jsonb end)), '{}'),
        coalesce(d -> 'quality', '{}'::jsonb), d ->> 'notes', it.id, d,
        jsonb_build_object('i', d ->> 'id', 'm', mid, 'mn', modelo, 'v', d -> 'version', 'y', d -> 'model_year',
          'p', case when jsonb_typeof(d -> 'price' -> 'value') = 'number' then d -> 'price' -> 'value' else 'null'::jsonb end, 'pk', coalesce(d -> 'price' -> 'kind', 'null'::jsonb),
          'b', coalesce(d -> 'body', 'null'::jsonb), 'f', coalesce(d -> 'powertrain' -> 'fuel', 'null'::jsonb), 'pr', coalesce(d -> 'powertrain' -> 'propulsion', 'null'::jsonb),
          't', coalesce(d -> 'powertrain' -> 'transmission', 'null'::jsonb), 'cv', case when jsonb_typeof(d -> 'powertrain' -> 'power_cv') = 'number' then d -> 'powertrain' -> 'power_cv' else 'null'::jsonb end,
          'k', case when jsonb_typeof(d -> 'highlights') = 'array' then d -> 'highlights' else '[]'::jsonb end, 'st', to_jsonb(coalesce(d ->> 'status', 'on_sale')),
          'e', coalesce(d -> 'powertrain' -> 'engine_desc', 'null'::jsonb), 'rn', it.id, 'nv', hoje_txt),
        hoje);
      nome := trim(concat_ws(' ', marca, modelo, d ->> 'version'));
      logs := logs || format('nova versão %s%s', d ->> 'version', coalesce(' (' || public.reais_txt(novo) || ')', ''));
      perform public.log_auto_change(actor, 'nova_versao', d ->> 'id', mid, 'Nova versão: ' || nome, coalesce(it.summary, it.title), null, public.reais_txt(novo), it.source, it.url, jsonb_build_object('radar', it.id));
      op := null; mudou_preco := false;
    end if;

    -- mudança de preço para o consumidor (price_changes), como o site faz: valor antigo pelo "antes R$", "redução de R$ N mil",
    -- "depois R$" (preço especial de lançamento) ou pelo preço anterior do mesmo tipo
    if mudou_preco then
      nota := coalesce(np ->> 'promo', '');
      antigo := null;
      m := regexp_match(nota, 'antes R\$ ?([0-9.]+)', 'i'); if m is not null then antigo := replace(m[1], '.', '')::int; end if;
      if antigo is null then m := regexp_match(nota, 'redução de R\$ ?([0-9]+) mil', 'i'); if m is not null then antigo := novo + m[1]::int * 1000; end if; end if;
      if antigo is null then m := regexp_match(nota, 'depois R\$ ?([0-9.]+)', 'i'); if m is not null then antigo := replace(m[1], '.', '')::int; end if; end if;
      if antigo is null and op is not null and (op ->> 'kind') is not distinct from coalesce(np ->> 'kind', op ->> 'kind') and jsonb_typeof(op -> 'value') = 'number' then antigo := (op ->> 'value')::numeric::int; end if;
      m := regexp_match(nota, 'até (\d{2})/(\d{2})/(\d{4})'); fim := case when m is not null then make_date(m[3]::int, m[2]::int, m[1]::int) end;
      tipo := case when nota <> '' then 'promocional' else 'definitivo' end;
      if antigo is not null and antigo > 0 and antigo <> novo and it.url ~ '^https?://' then
        insert into public.price_changes (version_id, old_price, new_price, change_type, ends_on, reason, source_name, source_url, reported_on, radar_item_id)
        values (x.id, antigo, novo, tipo, fim, coalesce(it.summary, it.title), it.source, it.url, it.date, it.id)
        on conflict (version_id, source_url) do nothing;
      end if;
      perform public.log_auto_change(actor, case when tipo = 'promocional' then 'oferta' else 'preco' end, x.id, mid,
        case when tipo = 'promocional' then 'Oferta: ' else 'Preço: ' end || nome,
        coalesce(it.summary, it.title) || case when tipo = 'promocional' then case when fim is not null then ' Vale até ' || to_char(fim, 'DD/MM/YYYY') || '; depois volta sozinho ao preço normal.' else ' Sem data de término informada.' end else '' end,
        public.reais_txt(coalesce(antigo, x.price)), public.reais_txt(novo), it.source, it.url, jsonb_build_object('radar', it.id, 'ate', fim));
    end if;
    aplicadas := aplicadas || (v ->> 'id');
  end loop;

  if cardinality(aplicadas) = 0 then raise exception 'nenhuma versão do pacote foi aplicada: %', p_id; end if;
  perform public.atualiza_faixa_modelo(mid);
  update public.radar_items set status = 'feito', applied_at = now(), applied_log = logs, applied_brand = marca, applied_model = modelo,
    raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('status', 'feito', 'applied_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'applied_log', to_jsonb(logs), 'applied_brand', marca, 'applied_model', modelo, 'applied_by', actor)
  where id = it.id;
  return jsonb_build_object('item', it.id, 'modelo', mid, 'versoes', to_jsonb(aplicadas), 'log', to_jsonb(logs));
end $$;

-- item do radar que não pede mudança no banco (ou que foi deixado de fora), com o motivo
create or replace function public.resolve_radar_item(p_id text, p_status text, p_motivo text)
returns void language plpgsql security definer set search_path = '' as $$
declare it public.radar_items; actor text;
begin
  if (select auth.uid()) is not null and not public.is_admin() then raise exception 'só para admin'; end if;
  if p_status not in ('feito', 'ignorado') then raise exception 'situação inválida: %', p_status; end if;
  actor := case when (select auth.uid()) is not null then 'admin' else 'claude' end;
  select * into it from public.radar_items where id = p_id for update;
  if not found then raise exception 'item do radar não encontrado: %', p_id; end if;
  if it.status <> 'novo' then return; end if;
  update public.radar_items set status = p_status, applied_at = now(), applied_log = array[p_motivo],
    raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('status', p_status, 'applied_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'applied_log', jsonb_build_array(p_motivo), 'applied_by', actor)
  where id = p_id;
  insert into public.auto_changes (actor, kind, brand, model, model_id, title, detail, source_name, source_url, ref)
  values (actor, 'radar', it.brand, it.model, it.model_id, case when p_status = 'ignorado' then 'Notícia deixada de fora: ' else 'Notícia sem mudança no site: ' end || it.title, p_motivo, it.source, it.url, jsonb_build_object('radar', it.id));
end $$;

-- 4) oferta com prazo: no dia seguinte ao fim, o preço volta ao que era antes da oferta
create or replace function public.encerra_ofertas()
returns integer language plpgsql security definer set search_path = '' as $$
declare pc record; x public.versions; n integer := 0; hoje date := (now() at time zone 'America/Sao_Paulo')::date; d jsonb;
begin
  for pc in select * from public.price_changes where change_type = 'promocional' and ends_on is not null and ends_on < hoje and encerrada_em is null order by ends_on loop
    select * into x from public.versions where id = pc.version_id for update;
    -- só volta se a versão ainda está com o preço da oferta e não chegou mudança mais nova depois dela
    if found and x.price = pc.new_price and not exists (select 1 from public.price_changes p2 where p2.version_id = pc.version_id and p2.created_at > pc.created_at) then
      d := coalesce(x.raw, '{}'::jsonb);
      d := jsonb_set(d, '{price_history}', coalesce(case when jsonb_typeof(d -> 'price_history') = 'array' then d -> 'price_history' end, '[]'::jsonb)
           || jsonb_build_array(jsonb_build_object('value', x.price, 'kind', x.price_kind, 'ref_month', x.price_ref_month, 'until', to_char(hoje, 'YYYY-MM-DD'))));
      d := public.jsonb_merge_fundo(d, jsonb_build_object('price', jsonb_build_object('value', pc.old_price, 'promo', null)));
      update public.versions set price = pc.old_price, price_promo = null, raw = d,
        catalog_row = case when catalog_row is null then null else catalog_row || jsonb_build_object('p', pc.old_price, 'up', to_char(hoje, 'YYYY-MM-DD')) end, updated_since = hoje
      where id = x.id;
      perform public.atualiza_faixa_modelo(x.model_id);
      perform public.log_auto_change('sistema', 'fim_oferta', x.id, x.model_id, 'Fim da oferta: ' || trim(concat_ws(' ', x.brand, x.model, x.version)),
        'A oferta valia até ' || to_char(pc.ends_on, 'DD/MM/YYYY') || '. O preço voltou ao normal.', public.reais_txt(pc.new_price), public.reais_txt(pc.old_price), pc.source_name, pc.source_url, jsonb_build_object('price_change', pc.id));
      n := n + 1;
    end if;
    update public.price_changes set encerrada_em = now() where id = pc.id;
  end loop;
  return n;
end $$;

-- 00:07 em Brasília

-- 5) painel
create or replace function public.admin_auto_changes(p_limit integer default 20, p_offset integer default 0)
returns table (id bigint, at timestamptz, actor text, kind text, brand text, model text, model_id text, version_id text, title text, detail text,
               old_value text, new_value text, source_name text, source_url text, total bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query select c.id, c.at, c.actor, c.kind, c.brand, c.model, c.model_id, c.version_id, c.title, c.detail, c.old_value, c.new_value, c.source_name, c.source_url,
    (select count(*) from public.auto_changes)
  from public.auto_changes c order by c.at desc, c.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 2000) offset greatest(coalesce(p_offset, 0), 0);
end $$;

create or replace function public.admin_ofertas_com_prazo()
returns table (version_id text, carro text, model_id text, preco_oferta integer, preco_normal integer, ate date, source_url text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query select v.id, trim(concat_ws(' ', v.brand, v.model, v.version)), v.model_id, pc.new_price, pc.old_price, pc.ends_on, pc.source_url
  from public.price_changes pc join public.versions v on v.id = pc.version_id
  where pc.change_type = 'promocional' and pc.encerrada_em is null and (pc.ends_on is null or pc.ends_on >= (now() at time zone 'America/Sao_Paulo')::date)
    and v.price = pc.new_price
  order by pc.ends_on nulls last, 2;
end $$;

-- ============================================================
-- 20261107110000_historico_organizado.sql
-- ============================================================
-- Painel "Alterações automáticas" mais organizado: cada alteração vem com a foto do carro, o link da página dele no site
-- e a notícia (ou fonte oficial) que levou à mudança. Também separa por tipo para os filtros do painel.
-- Só leitura: nada aqui muda dados do site.

-- foto atual do carro, na mesma ordem do site: o próprio ano, o ano mais próximo (o mais novo no empate), a foto antiga só do modelo
create or replace function public.foto_modelo(p_model_id text, p_ano integer default null)
returns text language sql stable security definer set search_path = '' as $$
  select 'https://ljgcvxadsekaicffztbi.supabase.co/storage/v1/object/public/' || m.bucket || '/' || m.storage_path
  from public.media m
  where m.kind = 'model_photo' and m.is_current and p_model_id is not null
    and (m.owner_id = p_model_id
         or (left(m.owner_id, length(p_model_id) + 1) = p_model_id || '_' and substr(m.owner_id, length(p_model_id) + 2) ~ '^(19|20)[0-9]{2}$'))
  order by
    (m.owner_id = p_model_id),                                                                             -- foto só do modelo por último
    case when p_ano is null or m.owner_id = p_model_id then 0 else abs(right(m.owner_id, 4)::int - p_ano) end, -- ano mais próximo
    right(m.owner_id, 4) desc                                                                               -- empate: o mais novo
  limit 1
$$;

-- endereço da página do modelo no site (só se ele aparece no site: tem versão no catálogo e não está escondido)
create or replace function public.pagina_modelo(p_model_id text)
returns text language sql stable security definer set search_path = '' as $$
  select '/carros/' || m.brand_id || '/' || substr(m.id, length(m.brand_id) + 2)
  from public.models m
  where m.id = p_model_id and m.id like m.brand_id || '-%'
    and exists (select 1 from public.versions v where v.model_id = m.id and v.catalog_row is not null and coalesce(v.catalog_row ->> 'st', '') <> 'discontinued')
    and not coalesce((select s.value -> 'hidden_models' from public.site_meta s where s.key = 'visibility') ? m.id, false)
    and not coalesce((select s.value -> 'hidden_brands' from public.site_meta s where s.key = 'visibility') ? m.brand_id, false)
$$;

-- tipo de cada alteração para os filtros do painel
create or replace function public.grupo_alteracao(p_kind text)
returns text language sql immutable set search_path = '' as $$
  select case when p_kind in ('preco', 'oferta', 'fim_oferta') then 'precos'
              when p_kind in ('nova_versao', 'situacao') then 'versoes'
              when p_kind = 'radar' then 'noticias'
              else 'cadastro' end
$$;

-- dentro de cada dia, o mais importante primeiro: preços e ofertas, versões novas, notícias e, por último, ajustes de cadastro
create or replace function public.ordem_alteracao(p_kind text)
returns integer language sql immutable set search_path = '' as $$
  select case public.grupo_alteracao(p_kind) when 'precos' then 0 when 'versoes' then 1 when 'noticias' then 2 else 3 end
$$;

-- histórico com tudo o que o painel mostra
create or replace function public.admin_historico(p_tipo text default null, p_limit integer default 20, p_offset integer default 0)
returns table (id bigint, at timestamptz, actor text, kind text, tipo text, brand text, model text, model_id text, version_id text, versao text,
               title text, detail text, old_value text, new_value text, ate date,
               fonte_tipo text, source_name text, source_url text, noticia_titulo text, noticia_data date,
               pagina text, foto text, total bigint)
language plpgsql stable security definer set search_path = '' as $$
declare sites jsonb := coalesce((select s.value from public.site_meta s where s.key = 'brand_sites'), '{}'::jsonb);
        inmetro text := (select s.url from public.sources s where s.id = 'inmetro-pbev-2026-ago14');
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  if p_tipo is not null and p_tipo not in ('precos', 'versoes', 'cadastro', 'noticias') then raise exception 'tipo inválido'; end if;
  return query
  with filtradas as (
    select c.* from public.auto_changes c where p_tipo is null or public.grupo_alteracao(c.kind) = p_tipo
  ), pag as (
    select f.* from filtradas f
    order by (f.at at time zone 'America/Sao_Paulo')::date desc, public.ordem_alteracao(f.kind), f.at desc, f.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 2000) offset greatest(coalesce(p_offset, 0), 0)
  )
  select c.id, c.at, c.actor, c.kind, public.grupo_alteracao(c.kind),
    coalesce(c.brand, v.brand, r.brand), coalesce(c.model, v.model, r.model), coalesce(c.model_id, v.model_id), c.version_id, v.version,
    c.title, c.detail, c.old_value, c.new_value,
    case when (c.ref ->> 'ate') ~ '^\d{4}-\d{2}-\d{2}$' then (c.ref ->> 'ate')::date else pc.ends_on end,
    -- de onde veio: notícia (radar ou oferta), tabela do Inmetro ou a fonte oficial da marca (pendências da auditoria)
    case when r.id is not null or c.kind in ('oferta', 'preco', 'fim_oferta') then 'noticia'
         when c.ref ? 'correcao' or c.source_name ilike '%inmetro%' then 'inmetro'
         when c.ref ? 'pendencia' then 'oficial'
         when c.source_url is not null then 'noticia' end,
    case when c.source_name is not null then c.source_name
         when c.ref ? 'pendencia' then 'Site oficial da ' || coalesce(c.brand, v.brand, 'marca') end,
    coalesce(c.source_url, pc.source_url, r.url,
             case when c.ref ? 'correcao' or c.source_name ilike '%inmetro%' then inmetro end,
             case when c.ref ? 'pendencia' then sites ->> lower(regexp_replace(normalize(coalesce(c.brand, v.brand, ''), NFKD), '[^A-Za-z0-9_]', '', 'g')) end),
    coalesce(r.title, r2.title), coalesce(r.date, r2.date),
    public.pagina_modelo(coalesce(c.model_id, v.model_id)),
    public.foto_modelo(coalesce(c.model_id, v.model_id),
      coalesce(case when (v.catalog_row ->> 'y') ~ '^\d{4}$' then (v.catalog_row ->> 'y')::int end, v.model_year,
               (select max(case when (v2.catalog_row ->> 'y') ~ '^\d{4}$' then (v2.catalog_row ->> 'y')::int end) from public.versions v2 where v2.model_id = c.model_id))),
    (select count(*) from filtradas)
  from pag c
  left join public.versions v on v.id = c.version_id
  left join public.radar_items r on r.id = c.ref ->> 'radar'
  left join public.price_changes pc on pc.id::text = c.ref ->> 'price_change'
  left join public.radar_items r2 on r2.id = pc.radar_item_id
  order by (c.at at time zone 'America/Sao_Paulo')::date desc, public.ordem_alteracao(c.kind), c.at desc, c.id desc;
end $$;

-- quantas alterações de cada tipo (para os botões de filtro)
create or replace function public.admin_historico_resumo()
returns table (tipo text, n bigint, semana bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query select public.grupo_alteracao(c.kind), count(*), count(*) filter (where c.at > now() - interval '7 days')
  from public.auto_changes c group by 1;
end $$;

-- ofertas em andamento, com foto, página e notícia
create or replace function public.admin_ofertas_andamento()
returns table (version_id text, marca text, modelo text, versao text, model_id text, preco_oferta integer, preco_normal integer, ate date,
               source_name text, source_url text, noticia_titulo text, pagina text, foto text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query select v.id, v.brand, v.model, v.version, v.model_id, pc.new_price, pc.old_price, pc.ends_on,
    coalesce(pc.source_name, r.source), coalesce(pc.source_url, r.url), r.title,
    public.pagina_modelo(v.model_id),
    public.foto_modelo(v.model_id, case when (v.catalog_row ->> 'y') ~ '^\d{4}$' then (v.catalog_row ->> 'y')::int else v.model_year end)
  from public.price_changes pc
  join public.versions v on v.id = pc.version_id
  -- a notícia da oferta: a ligada ao preço ou, se não tiver, a que o histórico registrou para esta versão
  left join lateral (
    select ri.title, ri.source, ri.url from public.radar_items ri
    where ri.id = coalesce(pc.radar_item_id,
      (select ac.ref ->> 'radar' from public.auto_changes ac where ac.version_id = v.id and ac.kind in ('oferta', 'preco') and ac.ref ? 'radar' order by ac.at desc limit 1))
  ) r on true
  where pc.change_type = 'promocional' and pc.encerrada_em is null and (pc.ends_on is null or pc.ends_on >= (now() at time zone 'America/Sao_Paulo')::date)
    and v.price = pc.new_price
  order by pc.ends_on nulls last, v.brand, v.model, v.version;
end $$;

-- ============================================================
-- 20261108090000_novidades.sql
-- ============================================================
-- Novidades (/novidades): lançamentos recentes de carros 0 km no Brasil, com regras fixas para entrar e sair.
--
-- Regras
--   Entra: carro que a marca lançou no Brasil com preço oficial (vendas ou pré-venda abertas) e que está no Autokan:
--     carro_novo     modelo que não era vendido aqui (inclui marca nova e modelo que volta ao mercado)     fica 90 dias
--     nova_geracao   geração nova de um modelo que já existia                                               fica 90 dias
--     reestilizacao  visual novo (frente, traseira, interior), não só a troca do ano-modelo                 fica 60 dias
--     versao_nova    versão inédita ou motorização nova num modelo que já existia                           fica 60 dias
--     serie_especial série ou edição especial à venda                                                        fica 60 dias
--   Não entra: só troca de ano-modelo, mudança de preço ou oferta, flagra, apresentação no exterior, "previsto para".
--   Data do lançamento: o dia em que a marca abriu as vendas ou a pré-venda com preço oficial no Brasil.
--   Sai: no fim do prazo, ou antes se as versões lançadas saírem de linha ou o carro sair do site.
--   Carro novo só entra depois que o dono do site aprova no Radar (por causa da arte); o resto o Claude registra sozinho.

create table public.lancamentos (
  id bigint generated always as identity primary key,
  model_id text not null references public.models(id) on delete cascade,
  tipo text not null check (tipo in ('carro_novo', 'nova_geracao', 'reestilizacao', 'versao_nova', 'serie_especial')),
  titulo text not null check (length(titulo) between 3 and 140),
  resumo text check (resumo is null or length(resumo) <= 400),
  versoes text[] not null default '{}',             -- versões lançadas; vazio = o modelo todo
  lancado_em date not null,
  data_precisao text not null default 'dia' check (data_precisao in ('dia', 'mes')),  -- 'mes' quando a fonte só diz o mês
  fonte text,
  fonte_url text check (fonte_url is null or fonte_url ~ '^https?://'),
  radar_item_id text references public.radar_items(id) on delete set null,
  registrado_por text not null default 'claude' check (registrado_por in ('claude', 'admin', 'sistema')),
  oculto boolean not null default false,
  created_at timestamptz not null default now(),
  unique (model_id, lancado_em)
);

comment on table public.lancamentos is 'Lançamentos recentes mostrados em /novidades. As regras de entrada e saída estão no topo da migração 20261108090000_novidades.';

create index lancamentos_data on public.lancamentos (lancado_em desc);

-- quantos dias cada tipo fica em Novidades
create or replace function public.lancamento_dias(p_tipo text)
returns integer language sql immutable set search_path = '' as $$
  select case when p_tipo in ('carro_novo', 'nova_geracao') then 90 else 60 end
$$;

-- o que aparece agora em /novidades (o site lê esta visão)
create or replace view public.lancamentos_no_ar with (security_invoker = on) as
select l.id, l.model_id, l.tipo, l.titulo, l.resumo, l.versoes, l.lancado_em, l.data_precisao, l.fonte, l.fonte_url,
       (l.lancado_em + public.lancamento_dias(l.tipo) - 1) as fica_ate
from public.lancamentos l
where not l.oculto
  and l.lancado_em <= (now() at time zone 'America/Sao_Paulo')::date
  and l.lancado_em + public.lancamento_dias(l.tipo) > (now() at time zone 'America/Sao_Paulo')::date
  -- ainda à venda (ou em pré-venda) no site: alguma das versões lançadas, ou do modelo quando a lista está vazia
  and exists (select 1 from public.versions v
              where v.model_id = l.model_id and v.catalog_row is not null
                and coalesce(v.catalog_row ->> 'st', 'on_sale') in ('on_sale', 'pre_order')
                and (cardinality(l.versoes) = 0 or v.id = any(l.versoes)));

-- registrar um lançamento (Claude nas tarefas automáticas, o dono pelo painel, o sistema quando um item do radar é aplicado)
create or replace function public.registra_lancamento(p_model_id text, p_tipo text, p_lancado_em date, p_titulo text, p_resumo text default null,
  p_versoes text[] default '{}', p_fonte text default null, p_fonte_url text default null, p_radar text default null,
  p_precisao text default 'dia', p_quem text default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare novo_id bigint; quem text; ate date; mo record;
begin
  if (select auth.uid()) is not null and not public.is_admin() then raise exception 'só para admin'; end if;
  quem := coalesce(p_quem, case when (select auth.uid()) is not null then 'admin' else 'claude' end);
  select m.id, m.name, b.name marca into mo from public.models m left join public.brands b on b.id = m.brand_id where m.id = p_model_id;
  if not found then raise exception 'modelo não existe no Autokan: %', p_model_id; end if;
  if p_lancado_em > (now() at time zone 'America/Sao_Paulo')::date then raise exception 'lançamento no futuro (%): entra quando abrir vendas ou pré-venda', p_lancado_em; end if;
  insert into public.lancamentos (model_id, tipo, titulo, resumo, versoes, lancado_em, data_precisao, fonte, fonte_url, radar_item_id, registrado_por)
  values (p_model_id, p_tipo, p_titulo, p_resumo,
          coalesce(array(select x from unnest(coalesce(p_versoes, '{}')) x where exists (select 1 from public.versions v where v.id = x and v.model_id = p_model_id)), '{}'),
          p_lancado_em, coalesce(p_precisao, 'dia'), p_fonte, p_fonte_url, p_radar, quem)
  on conflict (model_id, lancado_em) do nothing
  returning id into novo_id;
  if novo_id is null then return null; end if;
  ate := p_lancado_em + public.lancamento_dias(p_tipo) - 1;
  if ate >= (now() at time zone 'America/Sao_Paulo')::date then
    perform public.log_auto_change(quem, 'lancamento', case when cardinality(coalesce(p_versoes, '{}')) = 1 then p_versoes[1] end, p_model_id,
      'Lançamento: ' || p_titulo,
      coalesce(p_resumo || ' ', '') || 'Fica em Novidades até ' || to_char(ate, 'DD/MM/YYYY') || '.',
      null, to_char(p_lancado_em, 'DD/MM/YYYY'), p_fonte, p_fonte_url, jsonb_build_object('lancamento', novo_id) || case when p_radar is null then '{}'::jsonb else jsonb_build_object('radar', p_radar) end);
  end if;
  return novo_id;
end $$;

-- item do radar aplicado (pelo dono no site ou pelo Claude): carro novo ou versão nova entram em Novidades sozinhos.
-- O pacote do radar pode dizer o tipo, a data e o título em add_payload.lancamento, ou pedir para não entrar com "lancamento": false.
create or replace function public.lancamento_do_radar() returns trigger language plpgsql security definer set search_path = '' as $$
declare a jsonb; l jsonb; mid text; tipo text; vs text[]; titulo text; marca text; modelo text; nomes text;
begin
  if new.applied_at is null or old.applied_at is not null or new.status <> 'feito' or new.applied_model is null
     or new.kind not in ('novo_carro', 'nova_versao') then return new; end if;
  a := coalesce(new.add_payload, '{}'::jsonb);
  if a -> 'lancamento' = 'false'::jsonb then return new; end if;
  l := case when jsonb_typeof(a -> 'lancamento') = 'object' then a -> 'lancamento' else '{}'::jsonb end;
  mid := coalesce(a ->> 'model_id', new.model_id);
  if mid is null or not exists (select 1 from public.models where id = mid) then return new; end if;
  tipo := coalesce(l ->> 'tipo', case when new.kind = 'novo_carro' then 'carro_novo'
                                      when new.title ~* '(s[ée]rie especial|edi[çc][ãa]o (especial|limitada))' then 'serie_especial'
                                      else 'versao_nova' end);
  vs := coalesce(array(select e ->> 'id' from jsonb_array_elements(case when jsonb_typeof(a -> 'versions') = 'array' then a -> 'versions' else '[]'::jsonb end) e where e ? 'id'), '{}');
  select b.name, m.name into marca, modelo from public.models m left join public.brands b on b.id = m.brand_id where m.id = mid;
  if tipo = 'carro_novo' or tipo = 'nova_geracao' then titulo := trim(concat_ws(' ', coalesce(marca, new.applied_brand), coalesce(modelo, new.applied_model)));
  else
    select string_agg(v.version, ', ') into nomes from public.versions v where v.id = any(vs);
    titulo := trim(concat_ws(' ', coalesce(marca, new.applied_brand), coalesce(modelo, new.applied_model), case when cardinality(vs) = 1 then nomes end));
  end if;
  begin
    perform public.registra_lancamento(mid, tipo, least(coalesce((l ->> 'data')::date, new.date, (now() at time zone 'America/Sao_Paulo')::date), (now() at time zone 'America/Sao_Paulo')::date),
      left(coalesce(l ->> 'titulo', titulo), 140), left(coalesce(l ->> 'resumo', new.summary), 400), vs, new.source, new.url, new.id, 'dia', 'sistema');
  exception when others then
    raise warning 'lançamento do radar % não registrado: %', new.id, sqlerrm;   -- nunca atrapalha a aplicação do item
  end;
  return new;
end $$;

create trigger radar_items_lancamento after update of applied_at on public.radar_items for each row execute function public.lancamento_do_radar();

-- histórico: alteração sem versão (lançamento do modelo todo) também guarda a marca e o modelo
create or replace function public.log_auto_change(p_actor text, p_kind text, p_version_id text, p_model_id text, p_title text, p_detail text,
  p_old text default null, p_new text default null, p_source_name text default null, p_source_url text default null, p_ref jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $f$
declare v record;
begin
  select brand, model into v from public.versions where id = p_version_id;
  if not found then
    select b.name as brand, m.name as model into v from public.models m left join public.brands b on b.id = m.brand_id where m.id = p_model_id;
  end if;
  insert into public.auto_changes (actor, kind, brand, model, model_id, version_id, title, detail, old_value, new_value, source_name, source_url, ref)
  values (coalesce(p_actor, 'claude'), p_kind, v.brand, v.model, coalesce(p_model_id, (select model_id from public.versions where id = p_version_id)), p_version_id,
          p_title, p_detail, p_old, p_new, p_source_name, p_source_url, coalesce(p_ref, '{}'::jsonb));
end $f$;

-- histórico do painel: lançamento fica junto com versões novas
create or replace function public.grupo_alteracao(p_kind text)
returns text language sql immutable set search_path = '' as $$
  select case when p_kind in ('preco', 'oferta', 'fim_oferta') then 'precos'
              when p_kind in ('nova_versao', 'situacao', 'lancamento') then 'versoes'
              when p_kind = 'radar' then 'noticias'
              else 'cadastro' end
$$;

-- painel: o título e a data da matéria também para alterações que guardam só o link (lançamentos, cadastro)
create or replace function public.admin_historico(p_tipo text default null, p_limit integer default 20, p_offset integer default 0)
returns table (id bigint, at timestamptz, actor text, kind text, tipo text, brand text, model text, model_id text, version_id text, versao text,
               title text, detail text, old_value text, new_value text, ate date,
               fonte_tipo text, source_name text, source_url text, noticia_titulo text, noticia_data date,
               pagina text, foto text, total bigint)
language plpgsql stable security definer set search_path = '' as $$
declare sites jsonb := coalesce((select s.value from public.site_meta s where s.key = 'brand_sites'), '{}'::jsonb);
        inmetro text := (select s.url from public.sources s where s.id = 'inmetro-pbev-2026-ago14');
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  if p_tipo is not null and p_tipo not in ('precos', 'versoes', 'cadastro', 'noticias') then raise exception 'tipo inválido'; end if;
  return query
  with filtradas as (
    select c.* from public.auto_changes c where p_tipo is null or public.grupo_alteracao(c.kind) = p_tipo
  ), pag as (
    select f.* from filtradas f
    order by (f.at at time zone 'America/Sao_Paulo')::date desc, public.ordem_alteracao(f.kind), f.at desc, f.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 2000) offset greatest(coalesce(p_offset, 0), 0)
  )
  select c.id, c.at, c.actor, c.kind, public.grupo_alteracao(c.kind),
    coalesce(c.brand, v.brand, r.brand), coalesce(c.model, v.model, r.model), coalesce(c.model_id, v.model_id), c.version_id, v.version,
    c.title, c.detail, c.old_value, c.new_value,
    case when (c.ref ->> 'ate') ~ '^\d{4}-\d{2}-\d{2}$' then (c.ref ->> 'ate')::date else pc.ends_on end,
    case when r.id is not null or c.kind in ('oferta', 'preco', 'fim_oferta', 'lancamento') then 'noticia'
         when c.ref ? 'correcao' or c.source_name ilike '%inmetro%' then 'inmetro'
         when c.ref ? 'pendencia' then 'oficial'
         when c.source_url is not null then 'noticia' end,
    case when c.source_name is not null then c.source_name
         when c.ref ? 'pendencia' then 'Site oficial da ' || coalesce(c.brand, v.brand, 'marca') end,
    coalesce(c.source_url, pc.source_url, r.url,
             case when c.ref ? 'correcao' or c.source_name ilike '%inmetro%' then inmetro end,
             case when c.ref ? 'pendencia' then sites ->> lower(regexp_replace(normalize(coalesce(c.brand, v.brand, ''), NFKD), '[^A-Za-z0-9_]', '', 'g')) end),
    coalesce(r.title, r2.title, ne.title), coalesce(r.date, r2.date, ne.date),
    public.pagina_modelo(coalesce(c.model_id, v.model_id)),
    public.foto_modelo(coalesce(c.model_id, v.model_id),
      coalesce(case when (v.catalog_row ->> 'y') ~ '^\d{4}$' then (v.catalog_row ->> 'y')::int end, v.model_year,
               (select max(case when (v2.catalog_row ->> 'y') ~ '^\d{4}$' then (v2.catalog_row ->> 'y')::int end) from public.versions v2 where v2.model_id = c.model_id))),
    (select count(*) from filtradas)
  from pag c
  left join public.versions v on v.id = c.version_id
  left join public.radar_items r on r.id = c.ref ->> 'radar'
  left join public.price_changes pc on pc.id::text = c.ref ->> 'price_change'
  left join public.radar_items r2 on r2.id = pc.radar_item_id
  left join lateral (select x.title, x.date from (select n.title, n.date from public.news n where n.url = c.source_url union all
                     select ri.title, ri.date from public.radar_items ri where ri.url = c.source_url) x where c.source_url is not null limit 1) ne on true
  order by (c.at at time zone 'America/Sao_Paulo')::date desc, public.ordem_alteracao(c.kind), c.at desc, c.id desc;
end $$;


-- ============================================================
-- Só um administrador (antes 20261110190000_so_um_admin.sql, que tinha o e-mail escrito no código):
-- o e-mail do dono fica só na tabela admin_emails (copiada do banco antigo), que aceita uma linha só.
-- ============================================================
create unique index admin_emails_uma_linha on public.admin_emails ((true));

create or replace function public.so_um_admin() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.role = 'admin' and not exists (
    select 1 from auth.users u join public.admin_emails a on lower(a.email) = lower(u.email) where u.id = new.id
  ) then
    if tg_op = 'INSERT' then
      new.role := 'user';
    else
      raise exception 'Só a conta do dono do Autokan pode ser administradora.';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists profiles_so_um_admin on public.profiles;
create trigger profiles_so_um_admin before insert or update of role on public.profiles
  for each row execute function public.so_um_admin();

-- ============================================================
-- Peças que existiam só no banco do Supabase (criadas direto no painel, fora de supabase/migrations)
-- ============================================================

-- Visitas: sessões (anônimas ou logadas, sem IP) e eventos de uso. Acesso só pelo servidor.
create table public.site_sessions (
  id uuid primary key,
  visitor_id uuid not null,
  user_id uuid references auth.users(id) on delete set null,
  started_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  page_views integer not null default 0,
  events integer not null default 0,
  current_path text,
  landing_path text,
  referrer text,
  ref_domain text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  device text,
  browser text,
  os text,
  screen_w integer,
  language text,
  timezone text,
  is_new_visitor boolean not null default true
);
create index site_sessions_last_seen_idx on public.site_sessions (last_seen desc);
create index site_sessions_started_idx on public.site_sessions (started_at desc);
create index site_sessions_visitor_idx on public.site_sessions (visitor_id);
create index site_sessions_user_idx on public.site_sessions (user_id);
comment on table public.site_sessions is 'Sessões de visita (anônimas ou logadas). Sem IP. Acesso só via funções.';

create table public.site_events (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.site_sessions(id) on delete cascade,
  visitor_id uuid not null,
  user_id uuid references auth.users(id) on delete set null,
  type text not null check (type = any (array['page_view','spin','view_car','compare','save','vote','share','search','signup','login','click'])),
  path text,
  version_id text,
  model_id text,
  price_band integer,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index site_events_created_idx on public.site_events (created_at desc);
create index site_events_type_idx on public.site_events (type, created_at desc);
create index site_events_version_idx on public.site_events (version_id) where version_id is not null;
create index site_events_session_idx on public.site_events (session_id);
comment on table public.site_events is 'Eventos de uso do site. Acesso só via funções.';

-- Painel de uso: as mesmas funções que rodavam no Supabase
create or replace function public.admin_online()
 returns table(session_id uuid, visitor_id uuid, user_email text, user_name text, current_path text, device text, browser text, os text, ref_domain text, started_at timestamp with time zone, last_seen timestamp with time zone, page_views integer, events integer, is_new_visitor boolean, last_car text)
 language plpgsql stable security definer set search_path to '' as $function$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query
  select s.id, s.visitor_id, u.email::text, p.display_name, s.current_path,
         s.device, s.browser, s.os, s.ref_domain, s.started_at, s.last_seen,
         s.page_views, s.events, s.is_new_visitor,
         (select coalesce(v.display_name, v.brand||' '||v.model||' '||v.version)
            from public.site_events e join public.versions v on v.id = e.version_id
           where e.session_id = s.id and e.type = 'view_car'
           order by e.created_at desc limit 1)
    from public.site_sessions s
    left join auth.users u on u.id = s.user_id
    left join public.profiles p on p.id = s.user_id
   where s.last_seen > now() - interval '90 seconds'
   order by s.last_seen desc;
end $function$;

create or replace function public.admin_overview(p_days integer default 30)
 returns jsonb language plpgsql stable security definer set search_path to '' as $function$
declare
  tz constant text := 'America/Sao_Paulo';
  d_start timestamptz;
  today_start timestamptz := (date_trunc('day', now() at time zone tz)) at time zone tz;
  res jsonb;
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  p_days := greatest(1, least(coalesce(p_days,30), 365));
  d_start := today_start - make_interval(days => p_days - 1);

  with
  ses as (select * from public.site_sessions where last_seen >= d_start),
  ev  as (select * from public.site_events  where created_at >= d_start),
  days as (select generate_series((d_start at time zone tz)::date, (now() at time zone tz)::date, interval '1 day')::date as d)
  select jsonb_build_object(
    'generated_at', now(),
    'days', p_days,
    'online_now', (select count(*) from public.site_sessions where last_seen > now() - interval '90 seconds'),
    'online_logged', (select count(*) from public.site_sessions where last_seen > now() - interval '90 seconds' and user_id is not null),
    'visitors_today', (select count(distinct visitor_id) from public.site_sessions where last_seen >= today_start),
    'sessions_today', (select count(*) from public.site_sessions where last_seen >= today_start),
    'visitors', (select count(distinct visitor_id) from ses),
    'new_visitors', (select count(distinct visitor_id) from ses where is_new_visitor),
    'sessions', (select count(*) from ses),
    'page_views', (select coalesce(sum(page_views),0) from ses),
    'logged_sessions', (select count(*) from ses where user_id is not null),
    'avg_session_sec', (select coalesce(round(avg(extract(epoch from (last_seen - started_at)))),0) from ses),
    'bounce_rate', (select case when count(*)=0 then 0 else round(100.0 * count(*) filter (where events <= 1) / count(*),1) end from ses),
    'users_total', (select count(*) from auth.users),
    'users_period', (select count(*) from auth.users where created_at >= d_start),
    'users_today', (select count(*) from auth.users where created_at >= today_start),
    'votes_total', (select count(*) from public.votes),
    'voters_total', (select count(distinct user_id) from public.votes),
    'daily', (select coalesce(jsonb_agg(jsonb_build_object(
                'date', d,
                'visitors', (select count(distinct visitor_id) from ses where (last_seen at time zone tz)::date = d),
                'sessions', (select count(*) from ses where (started_at at time zone tz)::date = d),
                'page_views', (select count(*) from ev where type='page_view' and (created_at at time zone tz)::date = d),
                'signups', (select count(*) from auth.users where (created_at at time zone tz)::date = d)
              ) order by d), '[]'::jsonb) from days),
    'hourly_today', (select coalesce(jsonb_agg(jsonb_build_object('h', h, 'n', n) order by h), '[]'::jsonb) from (
                select extract(hour from s.last_seen at time zone tz)::int h, count(distinct s.visitor_id) n
                  from public.site_sessions s where s.last_seen >= today_start group by 1) t),
    'events_by_type', (select coalesce(jsonb_object_agg(type, n), '{}'::jsonb) from (select type, count(*) n from ev group by type) t),
    'top_cars', (select coalesce(jsonb_agg(t order by t.views desc), '[]'::jsonb) from (
                select e.version_id, coalesce(v.display_name, v.brand||' '||v.model||' '||v.version) as name,
                       v.price, count(*) views, count(distinct e.visitor_id) people
                  from ev e left join public.versions v on v.id = e.version_id
                 where e.type = 'view_car' and e.version_id is not null
                 group by 1,2,3 order by views desc limit 15) t),
    'top_voted', (select coalesce(jsonb_agg(t order by t.votes desc), '[]'::jsonb) from (
                select vo.version_id, coalesce(v.display_name, v.brand||' '||v.model||' '||v.version) as name, count(*) votes
                  from public.votes vo left join public.versions v on v.id = vo.version_id
                 group by 1,2 order by votes desc limit 10) t),
    'price_bands', (select coalesce(jsonb_agg(t order by t.band), '[]'::jsonb) from (
                select price_band band, count(*) n, count(distinct visitor_id) people
                  from ev where price_band is not null group by 1) t),
    'referrers', (select coalesce(jsonb_agg(t order by t.n desc), '[]'::jsonb) from (
                select coalesce(nullif(utm_source,''), ref_domain, 'Direto') src, count(*) n
                  from ses group by 1 order by n desc limit 10) t),
    'devices', (select coalesce(jsonb_object_agg(coalesce(device,'?'), n), '{}'::jsonb) from (select device, count(*) n from ses group by 1) t),
    'browsers', (select coalesce(jsonb_agg(t order by t.n desc), '[]'::jsonb) from (select coalesce(browser,'?') b, count(*) n from ses group by 1 order by 2 desc limit 6) t),
    'top_pages', (select coalesce(jsonb_agg(t order by t.n desc), '[]'::jsonb) from (
                select path, count(*) n from ev where type='page_view' and path is not null group by 1 order by 2 desc limit 10) t)
  ) into res;
  return res;
end $function$;

create or replace function public.admin_recent_events(p_limit integer default 40)
 returns table(created_at timestamp with time zone, type text, path text, car text, price_band integer, visitor_id uuid, user_email text, device text)
 language plpgsql stable security definer set search_path to '' as $function$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query
  select e.created_at, e.type, e.path,
         coalesce(v.display_name, v.brand||' '||v.model||' '||v.version),
         e.price_band, e.visitor_id, u.email::text, s.device
    from public.site_events e
    left join public.versions v on v.id = e.version_id
    left join auth.users u on u.id = e.user_id
    left join public.site_sessions s on s.id = e.session_id
   order by e.created_at desc
   limit least(coalesce(p_limit,40),200);
end $function$;

create or replace function public.admin_users(p_search text default null, p_limit integer default 50, p_offset integer default 0)
 returns table(user_id uuid, email text, display_name text, role text, provider text, created_at timestamp with time zone, last_sign_in_at timestamp with time zone, last_seen timestamp with time zone, sessions bigint, votes bigint, total bigint)
 language plpgsql stable security definer set search_path to '' as $function$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query
  with base as (
    select u.id, u.email::text em, p.display_name dn, p.role rl,
           coalesce(u.raw_app_meta_data->>'provider','email') pv,
           u.created_at ca, u.last_sign_in_at ls
      from auth.users u left join public.profiles p on p.id = u.id
     where p_search is null or p_search = ''
        or u.email ilike '%'||p_search||'%' or p.display_name ilike '%'||p_search||'%')
  select b.id, b.em, b.dn, b.rl, b.pv, b.ca, b.ls,
         (select max(s.last_seen) from public.site_sessions s where s.user_id = b.id),
         (select count(*) from public.site_sessions s where s.user_id = b.id),
         (select count(*) from public.votes v where v.user_id = b.id),
         count(*) over ()
    from base b
   order by b.ca desc
   limit least(coalesce(p_limit,50),200) offset greatest(coalesce(p_offset,0),0);
end $function$;

-- Versões no ar de duas funções que mudaram direto no Supabase
create or replace function public.admin_ofertas_andamento()
 returns table(version_id text, marca text, modelo text, versao text, model_id text, preco_oferta integer, preco_normal integer, ate date, source_name text, source_url text, noticia_titulo text, pagina text, foto text)
 language plpgsql stable security definer set search_path to '' as $function$
begin
  if not public.is_admin() then raise exception 'acesso negado'; end if;
  return query select v.id, v.brand, v.model, v.version, v.model_id, pc.new_price, pc.old_price, pc.ends_on,
    coalesce(pc.source_name, r.source), coalesce(pc.source_url, r.url), r.title,
    public.pagina_modelo(v.model_id),
    public.foto_modelo(v.model_id, case when (v.catalog_row ->> 'y') ~ '^\d{4}$' then (v.catalog_row ->> 'y')::int else v.model_year end)
  from public.price_changes pc
  join public.versions v on v.id = pc.version_id
  left join lateral (
    select ri.title, ri.source, ri.url from public.radar_items ri
    where ri.id = coalesce(pc.radar_item_id,
      (select ac.ref ->> 'radar' from public.auto_changes ac where ac.version_id = v.id and ac.kind in ('oferta', 'preco') and ac.ref ? 'radar' order by ac.at desc limit 1))
  ) r on true
  where pc.change_type = 'promocional' and pc.encerrada_em is null and (pc.ends_on is null or pc.ends_on >= (now() at time zone 'America/Sao_Paulo')::date)
    and v.price = pc.new_price
  order by pc.ends_on nulls last, v.brand, v.model, v.version;
end $function$;

create or replace function public.lancamento_do_radar()
 returns trigger language plpgsql security definer set search_path to '' as $function$
declare a jsonb; l jsonb; mid text; tipo text; vs text[]; titulo text; marca text; modelo text; nomes text;
begin
  if new.applied_at is null or old.applied_at is not null or new.status <> 'feito' or new.applied_model is null
     or new.kind not in ('novo_carro', 'nova_versao') then return new; end if;
  a := coalesce(new.add_payload, '{}'::jsonb);
  if a -> 'lancamento' = 'false'::jsonb then return new; end if;
  l := case when jsonb_typeof(a -> 'lancamento') = 'object' then a -> 'lancamento' else '{}'::jsonb end;
  mid := coalesce(a ->> 'model_id', new.model_id);
  if mid is null or not exists (select 1 from public.models where id = mid) then return new; end if;
  tipo := coalesce(l ->> 'tipo', case when new.kind = 'novo_carro' then 'carro_novo'
                                      when new.title ~* '(s[ée]rie especial|edi[çc][ãa]o (especial|limitada))' then 'serie_especial'
                                      else 'versao_nova' end);
  vs := coalesce(array(select e ->> 'id' from jsonb_array_elements(case when jsonb_typeof(a -> 'versions') = 'array' then a -> 'versions' else '[]'::jsonb end) e where e ? 'id'), '{}');
  select b.name, m.name into marca, modelo from public.models m left join public.brands b on b.id = m.brand_id where m.id = mid;
  if tipo = 'carro_novo' or tipo = 'nova_geracao' then titulo := trim(concat_ws(' ', coalesce(marca, new.applied_brand), coalesce(modelo, new.applied_model)));
  else
    select string_agg(v.version, ', ') into nomes from public.versions v where v.id = any(vs);
    titulo := trim(concat_ws(' ', coalesce(marca, new.applied_brand), coalesce(modelo, new.applied_model), case when cardinality(vs) = 1 then nomes end));
  end if;
  begin
    perform public.registra_lancamento(mid, tipo, least(coalesce((l ->> 'data')::date, new.date, (now() at time zone 'America/Sao_Paulo')::date), (now() at time zone 'America/Sao_Paulo')::date),
      left(coalesce(l ->> 'titulo', titulo), 140), left(coalesce(l ->> 'resumo', new.summary), 400), vs, new.source, new.url, new.id, 'dia', 'sistema');
  exception when others then
    raise warning 'lançamento do radar % não registrado: %', new.id, sqlerrm;
  end;
  return new;
end $function$;

-- Foto do carro: as imagens saíram do Storage do Supabase e são servidas pelo próprio site em /imagens/<pasta>/<arquivo>
create or replace function public.foto_modelo(p_model_id text, p_ano integer default null)
 returns text language sql stable security definer set search_path to '' as $function$
  select '/imagens/' || m.bucket || '/' || m.storage_path
  from public.media m
  where m.kind = 'model_photo' and m.is_current and p_model_id is not null
    and (m.owner_id = p_model_id
         or (left(m.owner_id, length(p_model_id) + 1) = p_model_id || '_' and substr(m.owner_id, length(p_model_id) + 2) ~ '^(19|20)[0-9]{2}$'))
  order by
    (m.owner_id = p_model_id),
    case when p_ano is null or m.owner_id = p_model_id then 0 else abs(right(m.owner_id, 4)::int - p_ano) end,
    right(m.owner_id, 4) desc
  limit 1
$function$;

-- ============================================================
-- Visitas sem acordar o banco a cada clique
-- ============================================================
-- O contador do site não grava mais direto no banco: cada sinal fica numa fila do Netlify Blobs e entra aqui
-- em lote (quando o painel abre e uma vez por dia), com a hora e a conta de quando aconteceu.
-- public.agora() devolve essa hora durante o lote (app.agora) e now() no resto do tempo.
create or replace function public.agora() returns timestamptz language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('app.agora', true), '')::timestamptz, now())
$$;

create or replace function public.track_ping(p_session uuid, p_visitor uuid, p_info jsonb default '{}'::jsonb)
 returns void language plpgsql security definer set search_path to '' as $function$
declare
  v_ref text := left(nullif(p_info->>'referrer',''), 500);
  v_agora timestamptz := public.agora();
begin
  if p_session is null or p_visitor is null then return; end if;
  if public.is_admin() then return; end if;  -- visita do dono não conta
  if pg_column_size(p_info) > 4000 then p_info := '{}'::jsonb; end if;

  insert into public.site_sessions as s (
    id, visitor_id, user_id, started_at, last_seen, current_path, landing_path, referrer, ref_domain,
    utm_source, utm_medium, utm_campaign, device, browser, os, screen_w, language, timezone, is_new_visitor)
  values (
    p_session, p_visitor, (select auth.uid()), v_agora, v_agora,
    left(p_info->>'path',300), left(p_info->>'path',300), v_ref,
    lower(substring(v_ref from '^https?://(?:www\.)?([^/:?#]+)')),
    left(p_info->>'utm_source',100), left(p_info->>'utm_medium',100), left(p_info->>'utm_campaign',100),
    left(p_info->>'device',20), left(p_info->>'browser',30), left(p_info->>'os',30),
    case when (p_info->>'screen_w') ~ '^\d{1,5}$' then (p_info->>'screen_w')::int end,
    left(p_info->>'language',20), left(p_info->>'timezone',60),
    not exists (select 1 from public.site_sessions x where x.visitor_id = p_visitor))
  on conflict (id) do update set
    last_seen    = greatest(s.last_seen, v_agora),
    user_id      = coalesce((select auth.uid()), s.user_id),
    current_path = coalesce(left(excluded.current_path,300), s.current_path)
  where s.visitor_id = p_visitor;   -- impede sequestrar a sessão de outro
end $function$;

create or replace function public.track_event(p_session uuid, p_visitor uuid, p_type text, p_path text default null, p_version_id text default null, p_model_id text default null, p_price_band integer default null, p_meta jsonb default '{}'::jsonb)
 returns void language plpgsql security definer set search_path to '' as $function$
declare v_recent int; v_agora timestamptz := public.agora();
begin
  if p_session is null or p_visitor is null or p_type is null then return; end if;
  if public.is_admin() then return; end if;  -- ação do dono não conta
  if not exists (select 1 from public.site_sessions s where s.id = p_session and s.visitor_id = p_visitor) then
    perform public.track_ping(p_session, p_visitor, jsonb_build_object('path', p_path));
  end if;

  -- limite anti-abuso: 120 eventos por minuto por sessão
  select count(*) into v_recent from public.site_events e
   where e.session_id = p_session and e.created_at > v_agora - interval '1 minute' and e.created_at <= v_agora;
  if v_recent >= 120 then return; end if;

  if p_meta is null or pg_column_size(p_meta) > 2000 then p_meta := '{}'::jsonb; end if;

  insert into public.site_events(session_id, visitor_id, user_id, type, path, version_id, model_id, price_band, meta, created_at)
  values (p_session, p_visitor, (select auth.uid()), p_type, left(p_path,300),
          left(p_version_id,120), left(p_model_id,120), p_price_band, p_meta, v_agora);

  update public.site_sessions s set
    last_seen   = greatest(s.last_seen, v_agora),
    events      = s.events + 1,
    page_views  = s.page_views + case when p_type = 'page_view' then 1 else 0 end,
    current_path= coalesce(left(p_path,300), s.current_path),
    user_id     = coalesce((select auth.uid()), s.user_id)
  where s.id = p_session;
exception when check_violation then
  return; -- tipo de evento desconhecido: ignora sem quebrar o site
end $function$;

-- Cada sinal que veio da fila (chave = nome do item no Blobs): impede gravar duas vezes o mesmo sinal
-- e guarda por alguns dias a hora de cada um, para contar quem estava online em cada minuto.
create table public.site_sinais (
  chave text primary key,
  session_id uuid not null,
  em timestamptz not null
);
create index site_sinais_em_idx on public.site_sinais (em);
comment on table public.site_sinais is 'Sinais do contador já gravados (fila do Netlify Blobs); apagados depois de alguns dias.';

-- p_lote: [{chave, em, conta (identity_id ou null), tipo: "ping" | "evento", sessao, visitante, info | evento}]
create or replace function public.grava_visitas(p_lote jsonb)
 returns integer language plpgsql security definer set search_path to '' as $function$
declare r jsonb; n integer := 0; v_uid uuid; e jsonb;
begin
  for r in select value from jsonb_array_elements(coalesce(p_lote, '[]'::jsonb)) order by value->>'em', value->>'chave' loop
    if (r->>'sessao') !~* '^[0-9a-f-]{36}$' or (r->>'visitante') !~* '^[0-9a-f-]{36}$' then continue; end if;
    insert into public.site_sinais (chave, session_id, em) values (r->>'chave', (r->>'sessao')::uuid, (r->>'em')::timestamptz)
      on conflict do nothing;
    if not found then continue; end if;
    v_uid := null;
    if nullif(r->>'conta', '') is not null then
      select u.id into v_uid from auth.users u where u.identity_id = r->>'conta';
    end if;
    perform set_config('app.agora', r->>'em', true);
    perform set_config('app.user_id', coalesce(v_uid::text, ''), true);
    if r->>'tipo' = 'ping' then
      perform public.track_ping((r->>'sessao')::uuid, (r->>'visitante')::uuid, coalesce(r->'info', '{}'::jsonb));
    else
      e := coalesce(r->'evento', '{}'::jsonb);
      perform public.track_event((r->>'sessao')::uuid, (r->>'visitante')::uuid, e->>'tipo', e->>'caminho',
        e->>'versao', e->>'modelo', case when (e->>'faixa') ~ '^-?\d{1,9}$' then (e->>'faixa')::int end, coalesce(e->'meta', '{}'::jsonb));
    end if;
    n := n + 1;
  end loop;
  perform set_config('app.agora', '', true);
  perform set_config('app.user_id', '', true);
  return n;
end $function$;

-- Pessoas online a cada minuto (o que o pg_cron fazia de minuto em minuto com log_online), calculado depois,
-- a partir dos sinais: do último minuto anotado até p_ate. Também apaga os sinais com mais de 3 dias.
create or replace function public.registra_online(p_ate timestamptz)
 returns integer language plpgsql security definer set search_path to '' as $function$
declare v_de timestamptz; v_ate timestamptz := date_trunc('minute', p_ate); n integer;
begin
  select max(minuto) + interval '1 minute' into v_de from public.site_online_log;
  v_de := coalesce(v_de, (select date_trunc('minute', min(em)) from public.site_sinais), v_ate);
  v_de := greatest(v_de, v_ate - interval '3 days');
  if v_de > v_ate then return 0; end if;
  insert into public.site_online_log (minuto, online)
    select m, (select count(distinct s.session_id)::int from public.site_sinais s where s.em > m - interval '90 seconds' and s.em <= m)
    from generate_series(v_de, v_ate, interval '1 minute') m
  on conflict (minuto) do update set online = greatest(public.site_online_log.online, excluded.online), estimado = false;
  get diagnostics n = row_count;
  delete from public.site_sinais where em < now() - interval '3 days';
  return n;
end $function$;
