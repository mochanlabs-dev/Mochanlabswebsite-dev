-- Central License Management System (CLMS). Database: mochanlabs_clms_db. Schema: clms.
-- Follows the Mochan Labs DB design document, with "tenants" named "clients".
-- Safe to run more than once. Apply with: node server/scripts/migrate-to-clms.js

create schema if not exists clms;

-- ---------------------------------------------------------------- people

create table if not exists clms.users (
  user_id       uuid primary key default gen_random_uuid(),
  user_name     varchar(100) not null,
  password_hash text not null,
  user_status   varchar(20) not null default 'active' check (user_status in ('active', 'inactive', 'locked')),
  user_phone    varchar(100),
  user_email    varchar(100),
  created_at    timestamptz not null default now(),
  created_by    uuid default '00000000-0000-0000-0000-000000000000',
  updated_at    timestamptz,
  updated_by    uuid default '00000000-0000-0000-0000-000000000000'
);
create unique index if not exists uq_user_name_lower on clms.users (lower(user_name));

create table if not exists clms.roles (
  role_id    uuid primary key default gen_random_uuid(),
  role_code  varchar(50) not null unique,
  role_name  varchar(250) not null,
  role_desc  text,
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid default '00000000-0000-0000-0000-000000000000',
  updated_at timestamptz,
  updated_by uuid
);

insert into clms.roles (role_code, role_name, role_desc) values
  ('mochanlabs_admin', 'Mochan Labs Administrator', 'Full control of the licensing system, for the Mochan Labs admin team'),
  ('admin', 'Administrator', 'Administrative control of assigned products and modules'),
  ('support', 'User Support', 'Read-only access to product, license and activation information')
on conflict (role_code) do nothing;

create table if not exists clms.user_roles (
  user_id     uuid not null references clms.users(user_id) on delete cascade,
  role_id     uuid not null references clms.roles(role_id) on delete restrict,
  assigned_at timestamptz not null default now(),
  assigned_by uuid references clms.users(user_id) on delete set null,
  revoked_at  timestamptz,
  revoked_by  uuid references clms.users(user_id) on delete set null,
  created_at  timestamptz not null default now(),
  created_by  uuid default '00000000-0000-0000-0000-000000000000',
  updated_at  timestamptz,
  updated_by  uuid,
  primary key (user_id, role_id)
);
create index if not exists idx_user_roles_role_id on clms.user_roles (role_id);

-- ---------------------------------------------------------------- products, clients, licences

create table if not exists clms.products (
  product_id       uuid primary key default gen_random_uuid(),
  product_code     varchar(50) not null unique,
  product_name     varchar(255) not null,
  product_desc     text,
  product_status   varchar(20) not null default 'active' check (product_status in ('active', 'inactive')),
  product_icon_url text,
  created_at       timestamptz not null default now(),
  created_by       uuid references clms.users(user_id) on delete set null,
  updated_at       timestamptz,
  updated_by       uuid references clms.users(user_id) on delete set null
);
create unique index if not exists idx_products_product_code_lower on clms.products (lower(product_code));

insert into clms.products (product_code, product_name, product_desc) values
  ('WBMS', 'Weighbridge Management System', 'Weighbridge, billing and compliance software for stone crushers and mines.'),
  ('ODTS', 'Order Dispatch Tracking System', 'Tracks dealer orders from booking to dispatch.')
on conflict (product_code) do nothing;

-- Keys now start with the product code itself, so the separate two-letter prefix is gone.
-- Keys issued earlier (WB-..., OD-...) stay exactly as they are.
alter table clms.products drop column if exists key_prefix;

-- A product code can be changed. Apps installed earlier keep asking with the old code, so the old ones are remembered.
alter table clms.products add column if not exists previous_codes text[] not null default '{}';

create table if not exists clms.clients (
  client_id     uuid primary key default gen_random_uuid(),
  client_code   varchar(50) not null unique,
  client_name   varchar(255) not null,
  address       text,
  phone         varchar(30),
  email         varchar(255),
  gst_number    varchar(15),
  client_status varchar(20) not null default 'active' check (client_status in ('active', 'inactive')),
  created_at    timestamptz not null default now(),
  created_by    uuid references clms.users(user_id) on delete set null,
  updated_at    timestamptz,
  updated_by    uuid references clms.users(user_id) on delete set null
);

create table if not exists clms.product_licenses (
  license_id   uuid primary key default gen_random_uuid(),
  license_key  text not null unique,
  client_id    uuid not null references clms.clients(client_id) on delete restrict,
  product_id   uuid not null references clms.products(product_id) on delete restrict,
  license_name varchar(255),
  notes        text,
  max_machines integer not null default 1 check (max_machines >= 1),
  grace_days   integer not null default 7 check (grace_days >= 0),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  -- what the licence covers: an installed computer, a browser login (web_code), and premium extras ({mobile})
  has_desktop  boolean not null default true,
  web_code     varchar(32) unique,
  features     text[] not null default '{}',
  created_at   timestamptz not null default now(),
  created_by   uuid references clms.users(user_id) on delete set null,
  updated_at   timestamptz,
  updated_by   uuid references clms.users(user_id) on delete set null
);
create index if not exists idx_product_licenses_client_id on clms.product_licenses (client_id);
create index if not exists idx_product_licenses_product_id on clms.product_licenses (product_id);

create table if not exists clms.license_activations (
  activation_id  uuid primary key default gen_random_uuid(),
  license_id     uuid not null references clms.product_licenses(license_id) on delete restrict,
  machine_id     text not null,
  machine_name   text,
  os             text,
  app_version    text,
  local_ip       text,
  last_ip        text,
  activated_at   timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  deactivated_at timestamptz,
  constraint uq_license_activations_license_machine unique (license_id, machine_id)
);

create table if not exists clms.mobile_accounts (
  license_id    uuid primary key references clms.product_licenses(license_id) on delete cascade,
  username      text not null,
  password_hash text not null,
  created_at    timestamptz not null default now(),
  last_login_at timestamptz,
  disabled_at   timestamptz
);
create unique index if not exists uq_mobile_accounts_username on clms.mobile_accounts (lower(username));

-- ---------------------------------------------------------------- logs

create table if not exists clms.activity_logs (
  activity_log_id bigint generated always as identity primary key,
  occurred_at     timestamptz not null default now(),
  event_code      varchar(500) not null,
  client_id       uuid references clms.clients(client_id) on delete set null,
  license_id      uuid references clms.product_licenses(license_id) on delete set null,
  activation_id   uuid references clms.license_activations(activation_id) on delete set null,
  product_code    varchar(100) not null default 'CLMS',
  actor           text not null default 'system',   -- admin user name, 'app', 'mobile' or 'system'
  details         text,
  ip_address      text
);
create index if not exists idx_activity_logs_client_time on clms.activity_logs (client_id, occurred_at desc);
create index if not exists idx_activity_logs_license_time on clms.activity_logs (license_id, occurred_at desc);
create index if not exists idx_activity_logs_event_time on clms.activity_logs (event_code, occurred_at desc);
create index if not exists idx_activity_logs_product_time on clms.activity_logs (product_code, occurred_at desc);

create table if not exists clms.audit_logs (
  audit_log_id  bigint generated always as identity primary key,
  occurred_at   timestamptz not null default now(),
  product_code  varchar(50) not null,
  actor_type    varchar(20) not null check (actor_type in ('user', 'system', 'api')),
  actor_user_id uuid,
  action_code   varchar(100) not null,
  entity_type   varchar(50),
  entity_id     uuid,
  details       text,
  ip_address    text
);
create index if not exists idx_audit_logs_product_time on clms.audit_logs (product_code, occurred_at desc);
create index if not exists idx_audit_logs_entity on clms.audit_logs (entity_type, entity_id, occurred_at desc);
create index if not exists idx_audit_logs_action_time on clms.audit_logs (action_code, occurred_at desc);

create table if not exists clms.login_attempts (
  id       bigint generated always as identity primary key,
  at       timestamptz not null default now(),
  username text,
  ip       text,
  success  boolean not null
);
create index if not exists idx_login_attempts_recent on clms.login_attempts (at desc);

-- With RLS on and no policies, only this server's direct connection can read or write.
do $$
declare t text;
begin
  foreach t in array array['users','roles','user_roles','products','clients','product_licenses','license_activations',
                           'mobile_accounts','activity_logs','audit_logs','login_attempts']
  loop
    execute format('alter table clms.%I enable row level security', t);
  end loop;
end $$;
