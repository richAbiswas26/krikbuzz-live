create extension if not exists pgcrypto;
create extension if not exists pg_cron;

create table if not exists public.users (
  id uuid primary key,
  email text not null unique,
  name text not null,
  password_hash text not null,
  role text not null default 'fan' check (role in ('fan', 'admin')),
  created_at timestamptz not null default now()
);

create table if not exists public.matches (
  id text primary key,
  status text not null default 'live',
  home_team text not null,
  away_team text not null,
  current_innings integer not null default 1
);

insert into public.matches (id, status, home_team, away_team)
values ('demo', 'live', 'India', 'Australia')
on conflict (id) do nothing;

create table if not exists public.balls (
  seq bigint generated always as identity primary key,
  match_id text not null references public.matches(id),
  innings integer not null,
  over_number integer not null,
  ball_in_over integer not null,
  bat_runs integer not null,
  extra_runs integer not null,
  total_runs integer not null,
  wicket integer not null default 0,
  legal_delivery integer not null,
  batsman text not null,
  bowler text not null,
  commentary text not null,
  created_at timestamptz not null default now()
);

create index if not exists balls_match_seq on public.balls(match_id, seq);
create index if not exists balls_innings_over on public.balls(match_id, innings, over_number);

create table if not exists public.predictions (
  id bigint generated always as identity primary key,
  match_id text not null references public.matches(id),
  user_id uuid not null references public.users(id),
  innings integer not null,
  over_number integer not null,
  bucket text not null check (bucket in ('0-5', '6-10', '11+')),
  points integer,
  created_at timestamptz not null default now(),
  unique(match_id, user_id, innings, over_number)
);

create table if not exists public.chat_messages (
  id bigint generated always as identity primary key,
  match_id text not null references public.matches(id),
  user_id uuid not null references public.users(id),
  name text not null,
  text text not null,
  created_at timestamptz not null default now()
);

create index if not exists chat_match_id on public.chat_messages(match_id, id);

create table if not exists public.chat_rate_limits (
  user_id uuid primary key references public.users(id) on delete cascade,
  window_started_at timestamptz not null,
  message_count integer not null
);

alter table public.balls enable row level security;
alter table public.chat_messages enable row level security;
alter table public.users enable row level security;
alter table public.matches enable row level security;
alter table public.predictions enable row level security;
alter table public.chat_rate_limits enable row level security;
drop policy if exists "Public can read demo balls" on public.balls;
create policy "Public can read demo balls" on public.balls
  for select to anon, authenticated using (match_id = 'demo');
drop policy if exists "Public can read demo chat" on public.chat_messages;
create policy "Public can read demo chat" on public.chat_messages
  for select to anon, authenticated using (match_id = 'demo');

grant select on public.balls, public.chat_messages to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'balls'
  ) then
    alter publication supabase_realtime add table public.balls;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_messages'
  ) then
    alter publication supabase_realtime add table public.chat_messages;
  end if;
end $$;

create or replace function public.get_demo_match_state(p_match_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches%rowtype;
  v_runs bigint;
  v_wickets bigint;
  v_legal_balls bigint;
  v_current_over integer;
  v_over_started boolean;
  v_batting_team text;
begin
  select * into v_match from public.matches where id = p_match_id;
  if not found then
    return null;
  end if;

  select coalesce(sum(total_runs), 0), coalesce(sum(wicket), 0),
         coalesce(sum(legal_delivery), 0)
    into v_runs, v_wickets, v_legal_balls
    from public.balls
    where match_id = p_match_id and innings = v_match.current_innings;

  v_current_over := floor(v_legal_balls / 6.0)::integer + 1;
  select exists (
    select 1 from public.balls
    where match_id = p_match_id
      and innings = v_match.current_innings
      and over_number = v_current_over
  ) into v_over_started;
  v_batting_team := case when mod(v_match.current_innings, 2) = 1
    then v_match.home_team else v_match.away_team end;

  return jsonb_build_object(
    'id', v_match.id,
    'status', v_match.status,
    'home_team', v_match.home_team,
    'away_team', v_match.away_team,
    'current_innings', v_match.current_innings,
    'current_over', v_current_over,
    'over_started', v_over_started,
    'innings_runs', v_runs,
    'wickets', v_wickets,
    'legal_balls', v_legal_balls,
    'run_rate', case when v_legal_balls = 0 then 0
      else round((v_runs * 6.0 / v_legal_balls)::numeric, 2) end,
    'batting_team', v_batting_team,
    'bowling_team', case when v_batting_team = v_match.home_team
      then v_match.away_team else v_match.home_team end
  );
end;
$$;

create or replace function public.get_match_leaderboard(p_match_id text)
returns table(name text, points bigint, predictions bigint, correct bigint)
language sql
security definer
set search_path = public
as $$
  select u.name,
    coalesce(sum(p.points), 0)::bigint,
    count(*)::bigint,
    count(*) filter (where p.points = 10)::bigint
  from public.predictions p
  join public.users u on u.id = p.user_id
  where p.match_id = p_match_id
  group by u.id, u.name
  order by coalesce(sum(p.points), 0) desc, count(*) desc, u.name asc
  limit 20;
$$;

create or replace function public.submit_match_prediction(
  p_match_id text,
  p_user_id uuid,
  p_innings integer,
  p_over integer,
  p_bucket text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches%rowtype;
  v_legal_balls bigint;
  v_current_over integer;
  v_over_started boolean;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then return 'MATCH_NOT_FOUND'; end if;
  if p_bucket not in ('0-5', '6-10', '11+') then return 'INVALID_BUCKET'; end if;
  if p_innings <> v_match.current_innings then return 'WRONG_INNINGS'; end if;

  select coalesce(sum(legal_delivery), 0) into v_legal_balls
  from public.balls where match_id = p_match_id and innings = p_innings;
  v_current_over := floor(v_legal_balls / 6.0)::integer + 1;
  select exists (
    select 1 from public.balls
    where match_id = p_match_id and innings = p_innings and over_number = v_current_over
  ) into v_over_started;

  if v_over_started then v_current_over := v_current_over + 1; end if;
  if v_current_over > 20 or p_over <> v_current_over then return 'PREDICTION_CLOSED'; end if;
  if exists (
    select 1 from public.balls
    where match_id = p_match_id and innings = p_innings and over_number = p_over
  ) then return 'OVER_STARTED'; end if;

  insert into public.predictions(match_id, user_id, innings, over_number, bucket)
  values (p_match_id, p_user_id, p_innings, p_over, p_bucket)
  on conflict (match_id, user_id, innings, over_number) do nothing;
  if not found then return 'DUPLICATE'; end if;
  return 'OK';
end;
$$;

create or replace function public.consume_chat_rate_limit(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_allowed boolean;
begin
  insert into public.chat_rate_limits as existing(user_id, window_started_at, message_count)
  values (p_user_id, now(), 1)
  on conflict (user_id) do update set
    window_started_at = case
      when existing.window_started_at <= now() - interval '10 seconds'
        then now()
      else existing.window_started_at end,
    message_count = case
      when existing.window_started_at <= now() - interval '10 seconds'
        then 1
      else existing.message_count + 1 end
  returning message_count <= 5 into v_allowed;
  return v_allowed;
end;
$$;

create or replace function public.simulate_demo_ball()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches%rowtype;
  v_innings integer;
  v_legal_balls bigint;
  v_wickets bigint;
  v_over_number integer;
  v_ball_in_over integer;
  v_bat_runs integer;
  v_extra_runs integer;
  v_total_runs integer;
  v_wicket integer;
  v_legal integer;
  v_batsman text;
  v_bowler text;
  v_over_runs bigint;
  v_updated_legal bigint;
  v_updated_wickets bigint;
  v_over_finished boolean;
  v_innings_finished boolean;
  v_bucket text;
  v_ball public.balls%rowtype;
begin
  select * into v_match from public.matches where id = 'demo' for update;
  if not found then raise exception 'Demo match is not configured'; end if;
  v_innings := v_match.current_innings;

  select coalesce(sum(legal_delivery), 0), coalesce(sum(wicket), 0)
    into v_legal_balls, v_wickets
    from public.balls where match_id = 'demo' and innings = v_innings;
  v_over_number := floor(v_legal_balls / 6.0)::integer + 1;
  v_ball_in_over := mod(v_legal_balls, 6)::integer + 1;
  select coalesce(sum(total_runs), 0) into v_over_runs
    from public.balls
    where match_id = 'demo' and innings = v_innings and over_number = v_over_number;

  v_legal := case when random() < 0.05 then 0 else 1 end;
  v_bat_runs := case when v_legal = 0 then 0
    else (array[0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 4, 6])[floor(random() * 12)::integer + 1]
    end;
  v_extra_runs := case when v_legal = 0 then floor(random() * 2)::integer + 1 else 0 end;
  v_total_runs := v_bat_runs + v_extra_runs;
  v_wicket := case when v_legal = 1 and v_wickets < 10 and random() < 0.05 then 1 else 0 end;
  v_batsman := (array['R. Sharma', 'S. Gill', 'V. Kohli', 'S. Iyer', 'H. Pandya', 'R. Jadeja'])
    [least(v_wickets::integer + 1, 6)];
  v_bowler := (array['P. Cummins', 'M. Starc', 'J. Hazlewood', 'A. Zampa'])
    [mod(v_over_number - 1, 4) + 1];

  insert into public.balls (
    match_id, innings, over_number, ball_in_over, bat_runs, extra_runs,
    total_runs, wicket, legal_delivery, batsman, bowler, commentary
  ) values (
    'demo', v_innings, v_over_number, v_ball_in_over, v_bat_runs, v_extra_runs,
    v_total_runs, v_wicket, v_legal, v_batsman, v_bowler,
    case when v_wicket = 1 then 'A wicket falls - ' || v_bowler || ' to ' || v_batsman || '.'
      when v_total_runs = 6 then 'Launched for six - ' || v_bowler || ' to ' || v_batsman || '.'
      when v_total_runs = 4 then 'Cracked away for four - ' || v_bowler || ' to ' || v_batsman || '.'
      when v_total_runs = 0 then 'A dot ball - ' || v_bowler || ' to ' || v_batsman || '.'
      else v_total_runs::text || ' run' || case when v_total_runs = 1 then '' else 's' end
        || ' added - ' || v_bowler || ' to ' || v_batsman || '.' end
  ) returning * into v_ball;

  v_updated_legal := v_legal_balls + v_legal;
  v_updated_wickets := v_wickets + v_wicket;
  v_over_finished := v_legal = 1 and mod(v_updated_legal, 6) = 0;
  v_innings_finished := v_updated_legal >= 120 or v_updated_wickets >= 10;

  if v_over_finished or v_innings_finished then
    v_bucket := case when v_over_runs + v_total_runs <= 5 then '0-5'
      when v_over_runs + v_total_runs <= 10 then '6-10' else '11+' end;
    update public.predictions p set points = case
      when p.bucket = v_bucket then 10
      when abs(
        case p.bucket when '0-5' then 0 when '6-10' then 1 else 2 end -
        case v_bucket when '0-5' then 0 when '6-10' then 1 else 2 end
      ) = 1 then 3 else 0 end
    where p.match_id = 'demo' and p.innings = v_innings
      and p.over_number = v_over_number and p.points is null;
  end if;

  if v_innings_finished then
    update public.matches set current_innings = current_innings + 1 where id = 'demo';
  end if;
  return to_jsonb(v_ball);
end;
$$;

revoke all on function public.get_demo_match_state(text) from public, anon, authenticated;
revoke all on function public.get_match_leaderboard(text) from public, anon, authenticated;
revoke all on function public.submit_match_prediction(text, uuid, integer, integer, text) from public, anon, authenticated;
revoke all on function public.consume_chat_rate_limit(uuid) from public, anon, authenticated;
revoke all on function public.simulate_demo_ball() from public, anon, authenticated;
grant execute on function public.get_demo_match_state(text) to service_role;
grant execute on function public.get_match_leaderboard(text) to service_role;
grant execute on function public.submit_match_prediction(text, uuid, integer, integer, text) to service_role;
grant execute on function public.consume_chat_rate_limit(uuid) to service_role;
grant execute on function public.simulate_demo_ball() to service_role;
