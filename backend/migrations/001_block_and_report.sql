-- 001: Block and report (Apple Guideline 1.2 / Google Play UGC policy)
-- Additive only: two new tables, nothing existing changes.
begin;

-- Who blocked whom. A block hides both users from each other.
create table if not exists public.user_blocks (
  id          bigint generated always as identity primary key,
  blocker_id  text not null references public.users(id) on delete cascade,
  blocked_id  text not null references public.users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  constraint user_blocks_unique unique (blocker_id, blocked_id),
  constraint user_blocks_not_self check (blocker_id <> blocked_id)
);
create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_id);

-- Reports about a user and/or a listing, reviewed by the team in Supabase.
create table if not exists public.user_reports (
  id                bigint generated always as identity primary key,
  reporter_id       text references public.users(id) on delete set null,
  reported_user_id  text references public.users(id) on delete set null,
  product_id        bigint references public.products(id) on delete set null,
  match_id          bigint references public.matches(id) on delete set null,
  reason            text not null check (reason in
                      ('spam', 'scam', 'inappropriate', 'offensive', 'prohibited_item', 'harassment', 'other')),
  details           text check (char_length(details) <= 1000),
  status            text not null default 'open' check (status in ('open', 'reviewed', 'actioned', 'dismissed')),
  created_at        timestamptz not null default now()
);
create index if not exists user_reports_open_idx on public.user_reports (status, created_at);

-- Only the backend (service key) may touch these tables; nothing is reachable with the public key.
alter table public.user_blocks  enable row level security;
alter table public.user_reports enable row level security;

commit;