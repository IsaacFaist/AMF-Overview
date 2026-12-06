-- AMF Overview: database setup for Supabase.
-- Run once: Supabase dashboard > SQL Editor > New query > paste all of this > Run.
-- Safe to run again (it skips what already exists).

-- Who is an admin (owner). The first account to sign up becomes the admin.
create table if not exists public.admins (
  user_id uuid primary key references auth.users on delete cascade
);
alter table public.admins enable row level security;
drop policy if exists "read own admin row" on public.admins;
create policy "read own admin row" on public.admins for select using (user_id = auth.uid());

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid())
$$;

-- All business records (customers, batches, parts, stand models, builds,
-- employees, owner-logged hours, payments). Admin only.
create table if not exists public.records (
  col text not null,
  id text not null,
  data jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
alter table public.records enable row level security;
drop policy if exists "admins manage records" on public.records;
create policy "admins manage records" on public.records for all using (public.is_admin()) with check (public.is_admin());

-- What an approved employee may see about themselves: name and rate (read only).
create table if not exists public.staff (
  user_id uuid primary key references auth.users on delete cascade,
  name text,
  rate numeric not null default 0,
  employee_id text,
  updated_at timestamptz not null default now()
);
alter table public.staff enable row level security;
drop policy if exists "admins manage staff" on public.staff;
create policy "admins manage staff" on public.staff for all using (public.is_admin()) with check (public.is_admin());
drop policy if exists "employee reads own staff row" on public.staff;
create policy "employee reads own staff row" on public.staff for select using (user_id = auth.uid());

-- Hours employees log themselves. No rate here: pay always uses the owner's rate history.
create table if not exists public.hours (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  date date not null,
  hours numeric not null check (hours > 0 and hours <= 24),
  note text,
  created_at timestamptz not null default now()
);
alter table public.hours enable row level security;
drop policy if exists "admins manage hours" on public.hours;
create policy "admins manage hours" on public.hours for all using (public.is_admin()) with check (public.is_admin());
drop policy if exists "employee reads own hours" on public.hours;
create policy "employee reads own hours" on public.hours for select using (user_id = auth.uid());
drop policy if exists "approved employee logs own hours" on public.hours;
create policy "approved employee logs own hours" on public.hours for insert
  with check (user_id = auth.uid() and exists (select 1 from public.staff s where s.user_id = auth.uid()));
drop policy if exists "employee deletes own recent hours" on public.hours;
create policy "employee deletes own recent hours" on public.hours for delete
  using (user_id = auth.uid() and date >= current_date - 7);

-- Access requests from people who created an account.
create table if not exists public.requests (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  name text not null,
  email text,
  created_at timestamptz not null default now()
);
alter table public.requests enable row level security;
drop policy if exists "admins manage requests" on public.requests;
create policy "admins manage requests" on public.requests for all using (public.is_admin()) with check (public.is_admin());
drop policy if exists "user reads own request" on public.requests;
create policy "user reads own request" on public.requests for select using (user_id = auth.uid());
drop policy if exists "user files own request" on public.requests;
create policy "user files own request" on public.requests for insert with check (user_id = auth.uid());

-- On sign-up: first account becomes admin; everyone after files an access request.
create or replace function public.amf_on_signup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.admins) then
    insert into public.admins (user_id) values (new.id);
  else
    insert into public.requests (user_id, name, email)
    values (new.id, coalesce(nullif(new.raw_user_meta_data->>'name', ''), new.email), new.email)
    on conflict (user_id) do nothing;
  end if;
  return new;
end $$;
drop trigger if exists amf_on_signup on auth.users;
create trigger amf_on_signup after insert on auth.users for each row execute function public.amf_on_signup();

-- Live updates across devices.
do $$
declare t text;
begin
  foreach t in array array['records','staff','hours','requests'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Table access for signed-in users. Row-level security above still decides
-- which rows each person can see or change. Visitors who aren't signed in get nothing.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.records, public.staff, public.hours, public.requests to authenticated;
grant select on public.admins to authenticated;
grant execute on function public.is_admin() to authenticated;
revoke all on public.records, public.staff, public.hours, public.requests, public.admins from anon;

-- Shifts: start time, end time and an optional break. Hours are worked out
-- here from the times, so they always match what was entered.
alter table public.hours add column if not exists start_time time;
alter table public.hours add column if not exists end_time time;
alter table public.hours add column if not exists break_minutes integer not null default 0;
alter table public.hours drop constraint if exists hours_break_minutes_check;
alter table public.hours add constraint hours_break_minutes_check check (break_minutes >= 0);

create or replace function public.amf_hours_from_times() returns trigger
language plpgsql set search_path = public as $$
declare mins integer;
begin
  if new.start_time is not null and new.end_time is not null then
    mins := (extract(epoch from (new.end_time - new.start_time)) / 60)::integer;
    if mins <= 0 then mins := mins + 1440; end if;  -- shift ends after midnight
    new.hours := round((mins - coalesce(new.break_minutes, 0))::numeric / 60, 2);
  end if;
  return new;
end $$;
drop trigger if exists amf_hours_from_times on public.hours;
create trigger amf_hours_from_times before insert or update on public.hours
  for each row execute function public.amf_hours_from_times();

-- Employees must give a start and end time.
drop policy if exists "approved employee logs own hours" on public.hours;
create policy "approved employee logs own hours" on public.hours for insert
  with check (user_id = auth.uid() and start_time is not null and end_time is not null
              and exists (select 1 from public.staff s where s.user_id = auth.uid()));

-- Manufacturing spec PDFs for stand models: a private storage bucket only
-- the owner can read or change. Files open through short-lived links.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('specs', 'specs', false, 52428800, array['application/pdf'])
on conflict (id) do update set public = false, file_size_limit = 52428800, allowed_mime_types = array['application/pdf'];

drop policy if exists "admins read specs" on storage.objects;
create policy "admins read specs" on storage.objects for select to authenticated
  using (bucket_id = 'specs' and public.is_admin());
drop policy if exists "admins add specs" on storage.objects;
create policy "admins add specs" on storage.objects for insert to authenticated
  with check (bucket_id = 'specs' and public.is_admin());
drop policy if exists "admins change specs" on storage.objects;
create policy "admins change specs" on storage.objects for update to authenticated
  using (bucket_id = 'specs' and public.is_admin()) with check (bucket_id = 'specs' and public.is_admin());
drop policy if exists "admins delete specs" on storage.objects;
create policy "admins delete specs" on storage.objects for delete to authenticated
  using (bucket_id = 'specs' and public.is_admin());
