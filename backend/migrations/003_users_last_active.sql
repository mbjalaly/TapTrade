begin;

alter table public.users add column if not exists last_active_at timestamptz;
alter table public.users alter column last_active_at set default now();

-- Everyone starts "active now", so nobody is paused right after release
update public.users set last_active_at = now() where last_active_at is null;

create index if not exists users_last_active_at_idx on public.users (last_active_at);

commit;