-- Kelvin: database setup
-- Paste this whole file into Supabase > SQL Editor > New query, then click Run.
-- It is safe to run more than once.

-- 1. CHANGE THIS if your admin email is different --------------------------
create table if not exists public.invites (
  email       text primary key,
  full_name   text not null,
  role        text not null default 'employee' check (role in ('admin','employee')),
  created_at  timestamptz not null default now()
);
insert into public.invites (email, full_name, role)
values ('zahid@motiongraphix.io', 'Zahid', 'admin')
on conflict (email) do nothing;

-- 2. Tables ------------------------------------------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  full_name   text not null,
  role        text not null default 'employee' check (role in ('admin','employee')),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists public.settings (
  id                       int primary key default 1 check (id = 1),
  screenshot_interval_min  int not null default 10 check (screenshot_interval_min between 1 and 60),
  idle_threshold_min       int not null default 5  check (idle_threshold_min between 1 and 60),
  screenshot_keep_days     int not null default 14 check (screenshot_keep_days between 1 and 365)
);
insert into public.settings (id) values (1) on conflict (id) do nothing;

create table if not exists public.work_sessions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles(id) on delete cascade,
  started_at      timestamptz not null default now(),
  ended_at        timestamptz,
  last_seen_at    timestamptz not null default now(),
  active_seconds  int not null default 0,
  idle_seconds    int not null default 0
);
create index if not exists work_sessions_user_start on public.work_sessions (user_id, started_at desc);

create table if not exists public.activity (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  session_id  uuid references public.work_sessions(id) on delete cascade,
  started_at  timestamptz not null,
  seconds     int not null check (seconds > 0),
  app         text not null,
  title       text not null default '',
  is_idle     boolean not null default false
);
create index if not exists activity_user_time on public.activity (user_id, started_at);

create table if not exists public.screenshots (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  session_id  uuid references public.work_sessions(id) on delete set null,
  taken_at    timestamptz not null,
  path        text not null unique,
  app         text not null default '',
  title       text not null default ''
);
create index if not exists screenshots_user_time on public.screenshots (user_id, taken_at desc);

-- 3. Helper functions --------------------------------------------------------
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and active);
$$;

create or replace function public.is_active_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active);
$$;

-- Only invited emails can create an account.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare inv public.invites;
begin
  select * into inv from public.invites where lower(email) = lower(new.email);
  if not found then
    raise exception 'EMAIL_NOT_INVITED';
  end if;
  insert into public.profiles (id, email, full_name, role)
  values (new.id, lower(new.email), inv.full_name, inv.role)
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 4. Security rules (row level security) ------------------------------------
alter table public.invites       enable row level security;
alter table public.profiles      enable row level security;
alter table public.settings      enable row level security;
alter table public.work_sessions enable row level security;
alter table public.activity      enable row level security;
alter table public.screenshots   enable row level security;

drop policy if exists invites_admin on public.invites;
create policy invites_admin on public.invites for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
drop policy if exists profiles_admin_update on public.profiles;
create policy profiles_admin_update on public.profiles for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select to authenticated using (true);
drop policy if exists settings_admin_update on public.settings;
create policy settings_admin_update on public.settings for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists sessions_read on public.work_sessions;
create policy sessions_read on public.work_sessions for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists sessions_insert on public.work_sessions;
create policy sessions_insert on public.work_sessions for insert to authenticated
  with check (user_id = auth.uid() and public.is_active_member());
drop policy if exists sessions_update on public.work_sessions;
create policy sessions_update on public.work_sessions for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_active_member());

drop policy if exists activity_read on public.activity;
create policy activity_read on public.activity for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists activity_insert on public.activity;
create policy activity_insert on public.activity for insert to authenticated
  with check (user_id = auth.uid() and public.is_active_member());

drop policy if exists shots_read on public.screenshots;
create policy shots_read on public.screenshots for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists shots_insert on public.screenshots;
create policy shots_insert on public.screenshots for insert to authenticated
  with check (user_id = auth.uid() and public.is_active_member());
drop policy if exists shots_admin_delete on public.screenshots;
create policy shots_admin_delete on public.screenshots for delete to authenticated
  using (public.is_admin());

-- 5. Private screenshot storage ---------------------------------------------
insert into storage.buckets (id, name, public)
values ('screenshots', 'screenshots', false)
on conflict (id) do nothing;

drop policy if exists shots_files_insert on storage.objects;
create policy shots_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'screenshots'
              and (storage.foldername(name))[1] = auth.uid()::text
              and public.is_active_member());
drop policy if exists shots_files_read on storage.objects;
create policy shots_files_read on storage.objects for select to authenticated
  using (bucket_id = 'screenshots'
         and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));
drop policy if exists shots_files_delete on storage.objects;
create policy shots_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'screenshots' and public.is_admin());

-- 6. Report functions used by the dashboard (they respect the rules above) --
create or replace function public.app_usage(p_user uuid, p_from timestamptz, p_to timestamptz)
returns table (app text, seconds bigint)
language sql stable security invoker set search_path = public as $$
  select a.app, sum(a.seconds)::bigint
  from public.activity a
  where a.user_id = p_user and a.started_at >= p_from and a.started_at < p_to and not a.is_idle
  group by a.app order by 2 desc;
$$;

create or replace function public.title_usage(p_user uuid, p_from timestamptz, p_to timestamptz)
returns table (app text, title text, seconds bigint)
language sql stable security invoker set search_path = public as $$
  select a.app, a.title, sum(a.seconds)::bigint
  from public.activity a
  where a.user_id = p_user and a.started_at >= p_from and a.started_at < p_to and not a.is_idle
  group by a.app, a.title order by 3 desc limit 200;
$$;

create or replace function public.hourly_activity(p_user uuid, p_from timestamptz, p_to timestamptz, p_tz text)
returns table (hour int, active_seconds bigint, idle_seconds bigint)
language sql stable security invoker set search_path = public as $$
  select extract(hour from (a.started_at at time zone p_tz))::int,
         coalesce(sum(a.seconds) filter (where not a.is_idle), 0)::bigint,
         coalesce(sum(a.seconds) filter (where a.is_idle), 0)::bigint
  from public.activity a
  where a.user_id = p_user and a.started_at >= p_from and a.started_at < p_to
  group by 1 order by 1;
$$;

create or replace function public.team_top_app(p_from timestamptz, p_to timestamptz)
returns table (user_id uuid, app text, seconds bigint)
language sql stable security invoker set search_path = public as $$
  select distinct on (t.user_id) t.user_id, t.app, t.seconds
  from (
    select a.user_id, a.app, sum(a.seconds)::bigint as seconds
    from public.activity a
    where a.started_at >= p_from and a.started_at < p_to and not a.is_idle
    group by a.user_id, a.app
  ) t
  order by t.user_id, t.seconds desc;
$$;

-- 7. API access (needed when "Grant API access to new tables automatically" is off)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.invites, public.profiles, public.settings,
  public.work_sessions, public.activity, public.screenshots to authenticated;
grant execute on function public.is_admin(), public.is_active_member(),
  public.app_usage(uuid, timestamptz, timestamptz), public.title_usage(uuid, timestamptz, timestamptz),
  public.hourly_activity(uuid, timestamptz, timestamptz, text), public.team_top_app(timestamptz, timestamptz) to authenticated;
revoke all on public.invites, public.profiles, public.settings, public.work_sessions, public.activity, public.screenshots from anon;

-- 8. Tracker problem log (lets the admin see errors from employee apps)
create table if not exists public.client_log (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  at          timestamptz not null default now(),
  message     text not null,
  app_version text
);
alter table public.client_log enable row level security;
drop policy if exists client_log_insert on public.client_log;
create policy client_log_insert on public.client_log for insert to authenticated with check (user_id = auth.uid());
drop policy if exists client_log_admin on public.client_log;
create policy client_log_admin on public.client_log for select to authenticated using (public.is_admin());
drop policy if exists client_log_admin_delete on public.client_log;
create policy client_log_admin_delete on public.client_log for delete to authenticated using (public.is_admin());
grant select, insert, delete on public.client_log to authenticated;
revoke all on public.client_log from anon;

-- 9. Team app usage for the dashboard home page
create or replace function public.team_app_usage(p_from timestamptz, p_to timestamptz)
returns table (app text, seconds bigint)
language sql stable security invoker set search_path = public as $$
  select a.app, sum(a.seconds)::bigint
  from public.activity a
  where a.started_at >= p_from and a.started_at < p_to and not a.is_idle
  group by a.app order by 2 desc limit 20;
$$;
grant execute on function public.team_app_usage(timestamptz, timestamptz) to authenticated;

-- 10. Public storage for app installers and automatic updates (no private data here)
insert into storage.buckets (id, name, public) values ('releases', 'releases', true) on conflict (id) do nothing;

-- 11. Why a work session ended: 'pause', 'clock_out' or 'auto' (stopped after long idle)
alter table public.work_sessions add column if not exists end_reason text;

-- 12. HR role: sees the whole team and can add or switch off employees, but cannot change settings or admins
alter table public.invites  drop constraint if exists invites_role_check;
alter table public.invites  add  constraint invites_role_check  check (role in ('admin','hr','employee'));
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add  constraint profiles_role_check check (role in ('admin','hr','employee'));

create or replace function public.can_view_all() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('admin','hr') and active);
$$;
grant execute on function public.can_view_all() to authenticated;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated using (id = auth.uid() or public.can_view_all());
drop policy if exists profiles_hr_update on public.profiles;
create policy profiles_hr_update on public.profiles for update to authenticated
  using (public.can_view_all() and role = 'employee') with check (role = 'employee');
drop policy if exists sessions_read on public.work_sessions;
create policy sessions_read on public.work_sessions for select to authenticated using (user_id = auth.uid() or public.can_view_all());
drop policy if exists activity_read on public.activity;
create policy activity_read on public.activity for select to authenticated using (user_id = auth.uid() or public.can_view_all());
drop policy if exists shots_read on public.screenshots;
create policy shots_read on public.screenshots for select to authenticated using (user_id = auth.uid() or public.can_view_all());
drop policy if exists shots_files_read on storage.objects;
create policy shots_files_read on storage.objects for select to authenticated
  using (bucket_id = 'screenshots' and ((storage.foldername(name))[1] = auth.uid()::text or public.can_view_all()));
drop policy if exists invites_hr_read on public.invites;
create policy invites_hr_read on public.invites for select to authenticated using (public.can_view_all());
drop policy if exists invites_hr_insert on public.invites;
create policy invites_hr_insert on public.invites for insert to authenticated with check (public.can_view_all() and role = 'employee');
drop policy if exists invites_hr_update on public.invites;
create policy invites_hr_update on public.invites for update to authenticated
  using (public.can_view_all() and role = 'employee') with check (role = 'employee');
drop policy if exists invites_hr_delete on public.invites;
create policy invites_hr_delete on public.invites for delete to authenticated using (public.can_view_all() and role = 'employee');

-- 13. Attendance: shift rules, holidays, manual fixes, leave requests
alter table public.settings add column if not exists shift_start text not null default '11:00';
alter table public.settings add column if not exists shift_end text not null default '20:00';
alter table public.settings add column if not exists late_after_min int not null default 30;
alter table public.settings add column if not exists half_day_under_hours numeric not null default 4;
alter table public.settings add column if not exists work_days int[] not null default '{1,2,3,4,5,6}';
alter table public.settings add column if not exists short_days int[] not null default '{5}';

create table if not exists public.holidays (
  day date primary key,
  name text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.attendance_overrides (
  user_id uuid not null references public.profiles(id) on delete cascade,
  day date not null,
  status text not null check (status in ('present','late','half','absent','leave','off')),
  note text not null default '',
  set_by uuid references public.profiles(id) on delete set null,
  set_at timestamptz not null default now(),
  primary key (user_id, day)
);
create table if not exists public.leave_requests (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  from_day date not null,
  to_day date not null,
  kind text not null default 'casual' check (kind in ('casual','sick','annual','unpaid','other')),
  reason text not null default '',
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  decided_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (to_day >= from_day)
);
create index if not exists leave_requests_user on public.leave_requests (user_id, from_day);

alter table public.holidays enable row level security;
alter table public.attendance_overrides enable row level security;
alter table public.leave_requests enable row level security;

drop policy if exists holidays_read on public.holidays;
create policy holidays_read on public.holidays for select to authenticated using (true);
drop policy if exists holidays_manage on public.holidays;
create policy holidays_manage on public.holidays for all to authenticated using (public.can_view_all()) with check (public.can_view_all());

drop policy if exists overrides_read on public.attendance_overrides;
create policy overrides_read on public.attendance_overrides for select to authenticated using (user_id = auth.uid() or public.can_view_all());
drop policy if exists overrides_manage on public.attendance_overrides;
create policy overrides_manage on public.attendance_overrides for all to authenticated using (public.can_view_all()) with check (public.can_view_all());

drop policy if exists leave_read on public.leave_requests;
create policy leave_read on public.leave_requests for select to authenticated using (user_id = auth.uid() or public.can_view_all());
drop policy if exists leave_request on public.leave_requests;
create policy leave_request on public.leave_requests for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and decided_by is null and public.is_active_member());
drop policy if exists leave_cancel on public.leave_requests;
create policy leave_cancel on public.leave_requests for delete to authenticated using (user_id = auth.uid() and status = 'pending');
drop policy if exists leave_decide on public.leave_requests;
create policy leave_decide on public.leave_requests for update to authenticated using (public.can_view_all()) with check (public.can_view_all());

grant select, insert, update, delete on public.holidays, public.attendance_overrides, public.leave_requests to authenticated;
revoke all on public.holidays, public.attendance_overrides, public.leave_requests from anon;
