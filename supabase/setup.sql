-- RSCustom: setup lengkap database untuk project baru (gabungan semua migrasi).
-- Jalankan sekali di Supabase Dashboard → SQL Editor.

-- ===== migrations/20261118000000_orders.sql =====
-- =========================================================
-- RSCustom: tabel pesanan, storage desain, realtime
-- Jalankan lewat `supabase db push` atau tempel di SQL Editor.
-- =========================================================

-- ---------- Admin ----------
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admins enable row level security;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

drop policy if exists "admin lihat daftar admin" on public.admins;
create policy "admin lihat daftar admin" on public.admins
  for select to authenticated using (public.is_admin());

-- ---------- Pesanan ----------
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  status text not null default 'baru'
    check (status in ('baru', 'dikonfirmasi', 'diproses', 'dikirim', 'selesai', 'dibatalkan')),

  product text not null check (char_length(product) <= 50),
  model text check (char_length(model) <= 80),
  color_name text check (char_length(color_name) <= 50),
  color_hex text check (color_hex ~ '^#[0-9a-fA-F]{6}$'),
  details jsonb not null default '{}'::jsonb,
  label jsonb,
  design_type text check (design_type in ('full', 'galeri', 'jasa')),
  gallery_choice text check (char_length(gallery_choice) <= 80),
  brief text check (char_length(brief) <= 2000),
  sizes jsonb not null default '{}'::jsonb,
  total_qty integer not null check (total_qty between 1 and 100000),
  needed_date date,
  note text check (char_length(note) <= 2000),

  customer_name text not null check (char_length(customer_name) between 2 and 100),
  customer_phone text not null check (customer_phone ~ '^(\+?62|0)8[0-9]{7,12}$'),
  customer_email text not null check (char_length(customer_email) <= 150),
  address text not null check (char_length(address) between 10 and 500),

  preview_url text,
  design_urls text[] not null default '{}',
  label_logo_url text,

  wa_admin_sent_at timestamptz,
  wa_customer_sent_at timestamptz,
  wa_error text
);

create index if not exists orders_created_at_idx on public.orders (created_at desc);

alter table public.orders enable row level security;

-- Pengunjung (anon) hanya boleh MEMBUAT pesanan baru, tidak bisa membaca/mengubah.
drop policy if exists "pengunjung buat pesanan" on public.orders;
create policy "pengunjung buat pesanan" on public.orders
  for insert to anon, authenticated
  with check (
    status = 'baru'
    and wa_admin_sent_at is null
    and wa_customer_sent_at is null
    and wa_error is null
  );

drop policy if exists "admin lihat pesanan" on public.orders;
create policy "admin lihat pesanan" on public.orders
  for select to authenticated using (public.is_admin());

drop policy if exists "admin ubah pesanan" on public.orders;
create policy "admin ubah pesanan" on public.orders
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- updated_at otomatis
create or replace function public.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists orders_touch on public.orders;
create trigger orders_touch before update on public.orders
  for each row execute function public.touch_updated_at();

-- ---------- Realtime ----------
-- 1) Dashboard admin: dengarkan perubahan tabel lewat WebSocket (postgres_changes)
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'orders'
  ) then
    alter publication supabase_realtime add table public.orders;
  end if;
end $$;

-- 2) Halaman pembeli: status pesanan dikirim lewat broadcast ke topik "order-<id>".
--    Pembeli tidak punya akses SELECT, jadi yang dikirim hanya status (tanpa data pribadi).
create or replace function public.broadcast_order_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status is distinct from old.status then
    perform realtime.send(
      jsonb_build_object('status', new.status, 'updated_at', new.updated_at),
      'status',
      'order-' || new.id::text,
      false
    );
  end if;
  return new;
end;
$$;

drop trigger if exists orders_broadcast_status on public.orders;
create trigger orders_broadcast_status after update of status on public.orders
  for each row execute function public.broadcast_order_status();

-- ---------- Storage: file desain ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('order-designs', 'order-designs', true, 5242880, array['image/png', 'image/jpeg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Pengunjung boleh upload (tidak boleh menimpa/menghapus). Path: <uuid pesanan>/<nama>.png|jpg
drop policy if exists "pengunjung upload desain" on storage.objects;
create policy "pengunjung upload desain" on storage.objects
  for insert to anon, authenticated
  with check (
    bucket_id = 'order-designs'
    and name ~ '^[0-9a-f-]{36}/[a-z0-9-]{1,40}\.(png|jpg)$'
  );

-- ===== migrations/20261118010000_status_notification.sql =====
-- Status terakhir yang sudah dikirim ke WA pembeli (agar tiap status hanya dikirim sekali)
alter table public.orders add column if not exists wa_status_notified text;

-- ===== migrations/20261128000000_tracking_payment_reviews_portfolio.sql =====
-- =========================================================
-- RSCustom: lacak pesanan, harga & pembayaran, catatan admin,
-- testimoni pembeli, dan galeri hasil karya.
-- =========================================================

-- ---------- Kolom baru di pesanan ----------
alter table public.orders
  add column if not exists estimate_total bigint check (estimate_total between 0 and 10000000000),
  add column if not exists price_total bigint check (price_total between 0 and 10000000000),
  add column if not exists dp_amount bigint check (dp_amount between 0 and 10000000000),
  add column if not exists paid_amount bigint not null default 0 check (paid_amount between 0 and 10000000000),
  add column if not exists payment_status text not null default 'belum'
    check (payment_status in ('belum', 'dp', 'lunas')),
  add column if not exists price_sent_at timestamptz,
  add column if not exists admin_note text check (char_length(admin_note) <= 2000),
  add column if not exists payment_proof_url text,
  add column if not exists proof_uploaded_at timestamptz,
  add column if not exists proof_notified_at timestamptz;

-- Pengunjung tetap hanya boleh membuat pesanan baru; kolom yang diisi admin harus kosong.
drop policy if exists "pengunjung buat pesanan" on public.orders;
create policy "pengunjung buat pesanan" on public.orders
  for insert to anon, authenticated
  with check (
    status = 'baru'
    and wa_admin_sent_at is null
    and wa_customer_sent_at is null
    and wa_error is null
    and price_total is null
    and dp_amount is null
    and paid_amount = 0
    and payment_status = 'belum'
    and price_sent_at is null
    and admin_note is null
    and payment_proof_url is null
    and proof_uploaded_at is null
    and proof_notified_at is null
  );

-- ---------- Helper ----------
create or replace function public.normalize_phone(p text)
returns text language sql immutable set search_path = '' as $$
  select case
    when d like '0%' then '62' || substr(d, 2)
    else d
  end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as d) s;
$$;

-- Cari pesanan dari kode "RS-XXXXXXXX" + nomor WA pemesan.
create or replace function public.find_order(p_code text, p_phone text)
returns public.orders language sql stable security definer set search_path = '' as $$
  select o.*
  from public.orders o
  where left(o.id::text, 8) = lower(left(regexp_replace(coalesce(p_code, ''), '[^0-9A-Fa-f]', '', 'g'), 8))
    and char_length(regexp_replace(coalesce(p_code, ''), '[^0-9A-Fa-f]', '', 'g')) >= 8
    and public.normalize_phone(o.customer_phone) = public.normalize_phone(p_phone)
  order by o.created_at desc
  limit 1;
$$;
revoke all on function public.find_order(text, text) from public, anon, authenticated;

-- ---------- Lacak pesanan (halaman cek-pesanan.html) ----------
-- Hanya mengembalikan data yang aman dilihat pemilik pesanan.
create or replace function public.track_order(p_code text, p_phone text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  o public.orders;
begin
  o := public.find_order(p_code, p_phone);
  if o.id is null then
    return null;
  end if;
  return jsonb_build_object(
    'id', o.id,
    'code', 'RS-' || upper(left(o.id::text, 8)),
    'created_at', o.created_at,
    'updated_at', o.updated_at,
    'status', o.status,
    'product', o.product,
    'model', o.model,
    'color_name', o.color_name,
    'total_qty', o.total_qty,
    'sizes', o.sizes,
    'needed_date', o.needed_date,
    'customer_name', o.customer_name,
    'preview_url', o.preview_url,
    'estimate_total', o.estimate_total,
    'price_total', o.price_total,
    'dp_amount', o.dp_amount,
    'paid_amount', o.paid_amount,
    'payment_status', o.payment_status,
    'payment_proof_url', o.payment_proof_url,
    'proof_uploaded_at', o.proof_uploaded_at,
    'has_review', exists (select 1 from public.reviews r where r.order_id = o.id)
  );
end;
$$;

-- ---------- Upload bukti pembayaran ----------
-- File diunggah dulu ke storage "order-designs/<id>/bukti-<timestamp>.png|jpg",
-- lalu URL-nya dicatat lewat fungsi ini (setelah kode + nomor WA dicocokkan).
create or replace function public.submit_payment_proof(p_code text, p_phone text, p_url text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  o public.orders;
begin
  o := public.find_order(p_code, p_phone);
  if o.id is null then
    raise exception 'Pesanan tidak ditemukan';
  end if;
  if o.status = 'dibatalkan' then
    raise exception 'Pesanan sudah dibatalkan';
  end if;
  if o.price_total is null then
    raise exception 'Harga pesanan belum ditetapkan admin';
  end if;
  if p_url !~ ('^https://[a-z0-9.-]+/storage/v1/object/public/order-designs/' || o.id::text || '/bukti-[0-9]{10,14}\.(png|jpg)$') then
    raise exception 'URL bukti pembayaran tidak valid';
  end if;
  update public.orders
    set payment_proof_url = p_url, proof_uploaded_at = now()
    where id = o.id;
  return true;
end;
$$;

-- ---------- Testimoni ----------
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.orders (id) on delete cascade,
  created_at timestamptz not null default now(),
  name text not null check (char_length(name) between 2 and 60),
  role text check (char_length(role) <= 80),
  rating smallint not null check (rating between 1 and 5),
  comment text not null check (char_length(comment) between 10 and 500),
  approved boolean not null default false
);
alter table public.reviews enable row level security;

drop policy if exists "admin kelola testimoni" on public.reviews;
create policy "admin kelola testimoni" on public.reviews
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Dashboard admin: badge testimoni baru secara realtime
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reviews'
  ) then
    alter publication supabase_realtime add table public.reviews;
  end if;
end $$;

-- Pembeli mengirim testimoni setelah pesanan "selesai" (satu kali per pesanan).
create or replace function public.submit_review(
  p_code text, p_phone text, p_name text, p_role text, p_rating int, p_comment text
)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  o public.orders;
begin
  o := public.find_order(p_code, p_phone);
  if o.id is null then
    raise exception 'Pesanan tidak ditemukan';
  end if;
  if o.status <> 'selesai' then
    raise exception 'Testimoni bisa dikirim setelah pesanan selesai';
  end if;
  if exists (select 1 from public.reviews where order_id = o.id) then
    raise exception 'Testimoni untuk pesanan ini sudah dikirim';
  end if;
  insert into public.reviews (order_id, name, role, rating, comment)
  values (
    o.id,
    left(trim(coalesce(nullif(p_name, ''), o.customer_name)), 60),
    nullif(left(trim(coalesce(p_role, '')), 80), ''),
    p_rating,
    trim(p_comment)
  );
  return true;
end;
$$;

-- Testimoni yang sudah disetujui admin, untuk ditampilkan di beranda.
create or replace function public.public_reviews()
returns table (name text, role text, rating smallint, comment text, product text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select r.name, r.role, r.rating, r.comment, o.product, r.created_at
  from public.reviews r
  join public.orders o on o.id = r.order_id
  where r.approved
  order by r.created_at desc
  limit 20;
$$;

grant execute on function public.track_order(text, text) to anon, authenticated;
grant execute on function public.submit_payment_proof(text, text, text) to anon, authenticated;
grant execute on function public.submit_review(text, text, text, text, int, text) to anon, authenticated;
grant execute on function public.public_reviews() to anon, authenticated;

-- ---------- Galeri hasil karya ----------
create table if not exists public.portfolio (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  title text not null check (char_length(title) between 2 and 80),
  category text not null default 'Kaos' check (char_length(category) <= 40),
  image_url text not null check (image_url ~ '^https://'),
  sort integer not null default 0,
  published boolean not null default true
);
alter table public.portfolio enable row level security;

drop policy if exists "pengunjung lihat galeri" on public.portfolio;
create policy "pengunjung lihat galeri" on public.portfolio
  for select to anon, authenticated using (published or public.is_admin());

drop policy if exists "admin kelola galeri" on public.portfolio;
create policy "admin kelola galeri" on public.portfolio
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('portfolio', 'portfolio', true, 5242880, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "admin upload galeri" on storage.objects;
create policy "admin upload galeri" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'portfolio' and public.is_admin());

drop policy if exists "admin hapus galeri" on storage.objects;
create policy "admin hapus galeri" on storage.objects
  for delete to authenticated
  using (bucket_id = 'portfolio' and public.is_admin());

-- ---------- Realtime pembeli: kirim sinyal juga saat harga/pembayaran berubah ----------
create or replace function public.broadcast_order_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(
    jsonb_build_object('status', new.status, 'updated_at', new.updated_at),
    'status',
    'order-' || new.id::text,
    false
  );
  return new;
end;
$$;

drop trigger if exists orders_broadcast_status on public.orders;
create trigger orders_broadcast_status
  after update of status, price_total, dp_amount, paid_amount, payment_status, payment_proof_url
  on public.orders
  for each row
  when (
    new.status is distinct from old.status
    or new.price_total is distinct from old.price_total
    or new.dp_amount is distinct from old.dp_amount
    or new.paid_amount is distinct from old.paid_amount
    or new.payment_status is distinct from old.payment_status
    or new.payment_proof_url is distinct from old.payment_proof_url
  )
  execute function public.broadcast_order_status();
