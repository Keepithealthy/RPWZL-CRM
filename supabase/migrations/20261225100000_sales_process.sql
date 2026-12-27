-- Running the sales process (SPEC 4.15; CONTRACT 5c): the segment, needs and offer of a lead, the contact plan (what to send or do next
-- and when) and the funnel. Clawbot sees the segment, the needs and the due step; amounts stay with people.

-- What we know about a lead as a customer. One row only for leads somebody has worked on.
create table crm.lead_sales (
  entry_id      int primary key references crm.reg_entry (id),
  segment       text check (segment in ('center_poz', 'poz', 'center', 'network', 'other')), -- null = worked out from the register
  brief         text check (length(brief) <= 4000),        -- what is known before the first contact
  needs         jsonb not null default '{}' check (jsonb_typeof(needs) = 'object'),
  offer_monthly int check (offer_monthly between 0 and 10000000), -- PLN net
  offer_setup   int check (offer_setup between 0 and 10000000),
  offer_at      date,
  offer_note    text check (length(offer_note) <= 2000),
  lost_reason   text check (lost_reason in ('price', 'no_need', 'timing', 'competitor', 'no_answer', 'other')),
  updated_at    timestamptz not null default now(),
  updated_by    smallint references crm.team_member (id)
);

-- Where a lead is in the contact plan (app_setting 'sales.plan'). step counts from 1; one past the last step = time to close the plan.
create table crm.lead_plan (
  entry_id   int primary key references crm.reg_entry (id),
  state      text not null default 'active' check (state in ('active', 'done', 'stopped')),
  step       smallint not null default 1 check (step between 1 and 20),
  due_at     date not null,
  tries      smallint not null default 0,                  -- unanswered calls in this step
  problem    text check (problem in ('bounce', 'bad_number')),
  reason     text check (reason in ('reply', 'talk', 'refused', 'dnc', 'status', 'manual', 'finished')),
  started_at timestamptz not null default now(),
  started_by smallint not null references crm.team_member (id),
  ended_at   timestamptz,
  constraint lead_plan_end check ((state = 'active') = (ended_at is null) and (state = 'active') = (reason is null))
);
create index lead_plan_due on crm.lead_plan (due_at) where state = 'active';
alter table crm.lead_sales enable row level security;
alter table crm.lead_plan enable row level security;
-- which template a message was written from, for the statistics
alter table crm.message add column template_id int references crm.template (id) on delete set null;
create index activity_template on crm.activity (template_id, occurred_at) where template_id is not null;

-- Working days ---------------------------------------------------------------------------------------------------------------------
create or replace function private.is_workday(p_day date) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  y int := extract(year from p_day); a int := y % 19; b int := y / 100; c int := y % 100; h int; l int; m int; v_easter date;
begin
  if extract(isodow from p_day) > 5 or to_char(p_day, 'MM-DD') in ('01-01', '01-06', '05-01', '05-03', '08-15', '11-01', '11-11', '12-24', '12-25', '12-26') then return false; end if;
  h := (19 * a + b - b / 4 - (b - (b + 8) / 25 + 1) / 3 + 15) % 30;
  l := (32 + 2 * (b % 4) + 2 * (c / 4) - h - c % 4) % 7;
  m := (a + 11 * h + 22 * l) / 451;
  v_easter := make_date(y, (h + l - 7 * m + 114) / 31, (h + l - 7 * m + 114) % 31 + 1);
  return p_day not in (v_easter + 1, v_easter + 60); -- Easter Monday, Corpus Christi
end $$;

-- the p_n-th working day after p_day; p_n = 0: p_day itself, or the first working day after it
create or replace function private.add_workdays(p_day date, p_n int) returns date
language plpgsql immutable set search_path = '' as $$
declare d date := p_day; n int := p_n;
begin
  while n > 0 loop d := d + 1; if private.is_workday(d) then n := n - 1; end if; end loop;
  while not private.is_workday(d) loop d := d + 1; end loop;
  return d;
end $$;

-- Segment ----------------------------------------------------------------------------------------------------------------------------
create or replace function private.segment_auto(e crm.reg_entry) returns text
language sql stable set search_path = '' as $$
  select case
    when e.kind::text <> 'p' then 'other'
    when not g.public and (e.nz > 3 or exists (select 1 from crm.network_member n where n.account_key = e.account_key)) then 'network'
    when g.commercial and e.spec1 >= 5 then case when g.poz then 'center_poz' else 'center' end
    when g.poz then 'poz' else 'other' end
  from (select coalesce(bool_or(d.facet = 'p.grp' and d.val = '0'), false) as poz, coalesce(bool_or(d.val = 'komercyjna'), false) as commercial, coalesce(bool_or(d.val = 'publiczna'), false) as public
        from crm.reg_dict d where d.id = any (e.fv) and (d.facet = 'p.grp' and d.val = '0' or d.facet = 'p.formType')) g $$;

create or replace function private.lead_segment(p_entry int) returns text
language sql stable set search_path = '' as $$
  select coalesce((select s.segment from crm.lead_sales s where s.entry_id = e.id), private.segment_auto(e)) from crm.reg_entry e where e.id = p_entry $$;

create or replace function private.sales_json(p_entry int) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('segment', s.segment, 'segmentAuto', private.segment_auto(e), 'brief', s.brief, 'needs', coalesce(s.needs, '{}'::jsonb),
    'offerMonthly', s.offer_monthly, 'offerSetup', s.offer_setup, 'offerAt', s.offer_at, 'offerNote', s.offer_note, 'lostReason', s.lost_reason)
  from crm.reg_entry e left join crm.lead_sales s on s.entry_id = e.id where e.id = p_entry $$;

-- The plan ----------------------------------------------------------------------------------------------------------------------------
-- steps [{kind: email|sms|call, name, days (working days after the step before), templates {any | <segment>: template name}}],
-- finish {days, status (name; null = the first paused status), returnDays}. Names, not ids: they survive a restore from the backup file.
create or replace function private.sales_plan() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce((select value from crm.app_setting where key = 'sales.plan'),
    '{"steps": [{"kind": "email", "name": "Pierwsza wiadomość", "days": 0, "templates": {}}, {"kind": "email", "name": "Przypomnienie", "days": 4, "templates": {}},
                {"kind": "call", "name": "Telefon", "days": 5, "templates": {}}, {"kind": "email", "name": "Ostatnia wiadomość", "days": 5, "templates": {}}],
      "finish": {"days": 5, "status": null, "returnDays": 90}}'::jsonb) $$;

create or replace function private.plan_kind(p_step int) returns text
language sql stable set search_path = '' as $$ select coalesce(private.sales_plan() -> 'steps' -> (p_step - 1) ->> 'kind', 'close') $$;

create or replace function private.plan_json(p crm.lead_plan) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('state', p.state, 'step', p.step, 'steps', jsonb_array_length(c -> 'steps'), 'kind', coalesce(s ->> 'kind', 'close'), 'name', s ->> 'name',
    'template', coalesce(s -> 'templates' ->> private.lead_segment(p.entry_id), s -> 'templates' ->> 'any'),
    'dueAt', p.due_at, 'tries', p.tries, 'problem', p.problem, 'reason', p.reason, 'startedAt', p.started_at, 'endedAt', p.ended_at)
  from (select c, c -> 'steps' -> (p.step - 1) as s from private.sales_plan() c) x where p.entry_id is not null $$;

create or replace function private.plan_advance(p_entry int, p_from date) returns void
language sql set search_path = '' as $$
  update crm.lead_plan p set step = p.step + 1, tries = 0, problem = null,
    due_at = private.add_workdays(p_from, greatest(1, coalesce((c -> 'steps' -> p.step::int ->> 'days')::int, (c -> 'finish' ->> 'days')::int)))
  from private.sales_plan() c where p.entry_id = p_entry and p.state = 'active' and p.step <= jsonb_array_length(c -> 'steps') $$;

create or replace function private.plan_stop(p_entry int, p_reason text) returns void
language sql set search_path = '' as $$
  update crm.lead_plan set state = case p_reason when 'finished' then 'done' else 'stopped' end, reason = p_reason, ended_at = now()
  where entry_id = p_entry and state = 'active' $$;

-- Every contact, whoever made it and however (a person, the bot, an answer found in the mailbox), is a row of crm.activity: this is where
-- the plan moves on or stops.
create or replace function private.plan_on_activity() returns trigger
language plpgsql set search_path = '' as $$
declare
  p       crm.lead_plan;
  v_today date := private.today();
begin
  select * into p from crm.lead_plan where entry_id = new.entry_id and state = 'active' for update;
  if not found or new.occurred_at < p.started_at then return null; end if;
  if new.outcome = 'odpowiedz' then perform private.plan_stop(p.entry_id, 'reply');
  elsif new.outcome in ('nie_zainteresowany', 'nie_chce_kontaktu') then perform private.plan_stop(p.entry_id, 'refused');
  elsif new.outcome in ('rozmowa', 'odbyte') then perform private.plan_stop(p.entry_id, 'talk');
  elsif new.outcome = 'odbity' then
    -- the e-mail did not arrive: its step is to be done again, to a corrected address
    update crm.lead_plan set step = case when p.step > 1 and private.plan_kind(p.step - 1) = 'email' then p.step - 1 else p.step end,
      due_at = v_today, problem = 'bounce', tries = 0 where entry_id = p.entry_id;
  elsif new.type = private.plan_kind(p.step) then
    if new.outcome in ('wyslano', 'sekretariat') then perform private.plan_advance(p.entry_id, v_today);
    elsif new.outcome = 'zly_numer' then update crm.lead_plan set problem = 'bad_number', due_at = v_today where entry_id = p.entry_id;
    elsif new.outcome in ('nie_odbiera', 'zajete', 'poczta_glosowa') and p.tries >= 2 then perform private.plan_advance(p.entry_id, v_today);
    elsif new.outcome in ('nie_odbiera', 'zajete', 'poczta_glosowa', 'oddzwonic') then
      update crm.lead_plan set tries = p.tries + case new.outcome when 'oddzwonic' then 0 else 1 end, due_at = private.add_workdays(v_today, 1), problem = null where entry_id = p.entry_id;
    end if;
  end if;
  return null;
end $$;
create trigger plan_on_activity after insert on crm.activity for each row when (new.outcome is not null) execute function private.plan_on_activity();

create or replace function private.plan_on_lead() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.dnc then perform private.plan_stop(new.entry_id, 'dnc');
  elsif (select s.stage from crm.lead_status s where s.id = new.status_id) <> 'open' then perform private.plan_stop(new.entry_id, 'status'); end if;
  return null;
end $$;
create trigger plan_on_lead after update of status_id, dnc on crm.lead for each row
  when (old.status_id is distinct from new.status_id or old.dnc is distinct from new.dnc) execute function private.plan_on_lead();

create or replace function api.plan_set(p_plan jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_owner();
  s       jsonb;
  k       text;
  v       text;
  v_steps jsonb := '[]';
  f       jsonb := p_plan -> 'finish';
  v_int   constant text := '^\d{1,3}$';
begin
  if jsonb_typeof(p_plan -> 'steps') is distinct from 'array' or jsonb_array_length(p_plan -> 'steps') not between 1 and 10 or jsonb_typeof(f) is distinct from 'object' then
    perform private.raise_err('CR422', 'invalid_payload', 'steps (1..10) and finish are required');
  end if;
  for s in select x from jsonb_array_elements(p_plan -> 'steps') x loop
    if coalesce(s ->> 'kind', '') not in ('email', 'sms', 'call') or private.patch_text(s, 'name', 80) is null
       or coalesce(s ->> 'days', '') !~ v_int or (s ->> 'days')::int > 60 or jsonb_typeof(coalesce(s -> 'templates', '{}')) <> 'object' then
      perform private.raise_err('CR422', 'invalid_payload', 'a step needs kind, name (up to 80), days 0..60 and templates');
    end if;
    for k, v in select * from jsonb_each_text(coalesce(s -> 'templates', '{}')) loop
      if k not in ('any', 'center_poz', 'poz', 'center', 'network', 'other') then perform private.raise_err('CR422', 'invalid_payload', 'unknown segment ' || left(k, 40)); end if;
      if v is not null and not exists (select 1 from crm.template t where t.kind = s ->> 'kind' and t.name = v) then
        perform private.raise_err('CR422', 'invalid_payload', 'no template ' || left(v, 100));
      end if;
    end loop;
    v_steps := v_steps || jsonb_build_object('kind', s ->> 'kind', 'name', private.patch_text(s, 'name', 80), 'days', (s ->> 'days')::int, 'templates', jsonb_strip_nulls(coalesce(s -> 'templates', '{}')));
  end loop;
  if coalesce(f ->> 'days', '') !~ v_int or (f ->> 'days')::int not between 1 and 60 or coalesce(f ->> 'returnDays', '') !~ v_int or (f ->> 'returnDays')::int not between 1 and 730 then
    perform private.raise_err('CR422', 'invalid_payload', 'finish.days 1..60, finish.returnDays 1..730');
  end if;
  if f ->> 'status' is not null and not exists (select 1 from crm.lead_status x where x.name = f ->> 'status' and x.active and x.stage in ('paused', 'lost')) then
    perform private.raise_err('CR422', 'invalid_payload', 'finish.status must be an active paused or lost status');
  end if;
  insert into crm.app_setting (key, value, updated_by)
  values ('sales.plan', jsonb_build_object('steps', v_steps, 'finish', jsonb_build_object('days', (f ->> 'days')::int, 'status', f ->> 'status', 'returnDays', (f ->> 'returnDays')::int)), v_me)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = v_me;
  return private.sales_plan();
end $$;

-- Puts leads on the plan: p_options {startAt, perDay}. The first steps are spread over working days, at most perDay a day together with
-- those already planned. A lead that cannot start is skipped and counted. A new or paused lead gets the first open status after the default one.
create or replace function api.plan_start(p_target jsonb, p_options jsonb) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me    smallint := private.require_member();
  v_ids   int[] := private.resolve_target(p_target, v_me, 500);
  v_kind  text := private.plan_kind(1);
  v_per   int := coalesce((p_options ->> 'perDay')::int, 1000);
  v_day   date := private.add_workdays(greatest(coalesce((p_options ->> 'startAt')::date, private.today()), private.today()), 0);
  v_first date := v_day;
  v_id    int;
  v_why   text;
  v_n     int := 0;
  v_skip  jsonb := '{}';
  v_stage text;
  v_new   boolean;
  v_open  smallint := (select id from crm.lead_status where active and stage = 'open' and not is_default order by sort limit 1); -- "Do kontaktu"
begin
  if v_per < 1 or v_day > private.today() + 366 then perform private.raise_err('CR422', 'invalid_payload', 'perDay from 1, startAt within a year'); end if;
  perform pg_advisory_xact_lock(hashtext('crm.plan_start'));
  if p_target ? 'entryIds' then -- in the order given
    select coalesce(array_agg(t.x order by t.n), '{}') into v_ids from (select j.x::int as x, min(j.n) as n from jsonb_array_elements_text(p_target -> 'entryIds') with ordinality j(x, n) group by 1) t where t.x = any (v_ids);
  end if;
  foreach v_id in array v_ids loop
    select case when l.dnc then 'dnc' when not e.in_register then 'gone' when s.stage in ('won', 'lost') then 'closed'
                when exists (select 1 from crm.lead_plan p where p.entry_id = e.id and p.state = 'active') then 'active'
                when v_kind = 'email' and cardinality(private.lead_emails(e.id)) = 0 or v_kind <> 'email' and cardinality(private.lead_phones(e.id)) = 0 then 'noContact' end
      into v_why from crm.reg_entry e left join crm.lead l on l.entry_id = e.id left join crm.lead_status s on s.id = l.status_id where e.id = v_id;
    if v_why is not null then
      v_skip := v_skip || jsonb_build_object(v_why, coalesce((v_skip ->> v_why)::int, 0) + 1);
      continue;
    end if;
    while (select count(*) from crm.lead_plan p where p.state = 'active' and p.step = 1 and p.due_at = v_day) >= v_per loop v_day := private.add_workdays(v_day, 1); end loop;
    if v_n = 0 then v_first := v_day; end if;
    perform private.ensure_lead(v_id, v_me);
    select s.stage, s.is_default into v_stage, v_new from crm.lead l join crm.lead_status s on s.id = l.status_id where l.entry_id = v_id;
    if v_open is not null and (v_new or v_stage = 'paused') then
      perform api.lead_update(v_id, (select version from crm.lead where entry_id = v_id), jsonb_build_object('statusId', v_open)
        || case when v_stage = 'paused' then '{"nextStepAt": null, "nextStepNote": null}'::jsonb else '{}'::jsonb end);
    end if;
    insert into crm.lead_plan (entry_id, due_at, started_by) values (v_id, v_day, v_me)
    on conflict (entry_id) do update set state = 'active', step = 1, due_at = excluded.due_at, tries = 0, problem = null, reason = null, started_at = now(), started_by = v_me, ended_at = null;
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('started', v_n, 'skipped', v_skip, 'from', case when v_n > 0 then v_first end, 'to', case when v_n > 0 then v_day end);
end $$;

-- skip: on to the next step without doing this one | postpone (p_date) | stop | resume (a stopped plan, from the same step) |
-- close: nobody answered; the lead gets the status and the return date from the plan's settings
create or replace function api.plan_act(p_entry_id int, p_action text, p_date date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_member();
  p    crm.lead_plan;
  f    jsonb := private.sales_plan() -> 'finish';
  v_st smallint;
begin
  select * into p from crm.lead_plan where entry_id = p_entry_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'no contact plan for ' || p_entry_id); end if;
  if coalesce(p_action, '') not in ('skip', 'postpone', 'stop', 'resume', 'close') then perform private.raise_err('CR422', 'invalid_payload', 'action'); end if;
  if (p_action = 'resume') = (p.state = 'active') or (p_action = 'skip' and private.plan_kind(p.step) = 'close') then
    perform private.raise_err('CR409', 'plan_state', 'the plan is ' || p.state);
  end if;
  if p_action = 'skip' then perform private.plan_advance(p_entry_id, private.today());
  elsif p_action = 'postpone' then
    if p_date is null or p_date not between private.today() and private.today() + 366 then perform private.raise_err('CR422', 'invalid_payload', 'date from today, within a year'); end if;
    update crm.lead_plan set due_at = p_date where entry_id = p_entry_id;
  elsif p_action = 'stop' then perform private.plan_stop(p_entry_id, 'manual');
  elsif p_action = 'resume' then
    if exists (select 1 from crm.lead where entry_id = p_entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
    update crm.lead_plan set state = 'active', due_at = private.add_workdays(private.today(), 0), reason = null, ended_at = null, started_by = v_me where entry_id = p_entry_id;
  else
    perform private.plan_stop(p_entry_id, 'finished');
    select s.id into v_st from crm.lead_status s where s.active and (s.name = f ->> 'status' or s.stage = 'paused') order by (s.name is not distinct from f ->> 'status') desc, s.sort limit 1;
    perform api.lead_update(p_entry_id, (select version from crm.lead where entry_id = p_entry_id), jsonb_strip_nulls(jsonb_build_object('statusId', v_st))
      || jsonb_build_object('nextStepAt', private.today() + (f ->> 'returnDays')::int, 'nextStepNote', 'Wrócić do tematu (nie odpowiedzieli na plan kontaktu)'));
    if v_st is not null and (select stage from crm.lead_status where id = v_st) = 'lost' then
      insert into crm.lead_sales (entry_id, lost_reason, updated_by) values (p_entry_id, 'no_answer', v_me)
      on conflict (entry_id) do update set lost_reason = 'no_answer', updated_at = now(), updated_by = v_me;
    end if;
  end if;
  select * into p from crm.lead_plan where entry_id = p_entry_id;
  return private.plan_json(p);
end $$;

-- the last e-mail to this address (or to any, when null) that went out through the CRM
create or replace function private.last_sent(p_entry int, p_to text) returns int
language sql stable set search_path = '' as $$
  select m.id from crm.message m where m.entry_id = p_entry and m.kind = 'email' and m.direction = 'out' and m.status = 'sent' and m.thread_id is not null
    and m.error is null and (p_to is null or lower(m.to_addr) = p_to) order by m.id desc limit 1 $$;

-- On the card ---------------------------------------------------------------------------------------------------------------------------
create or replace function api.sales_get(p_entry_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_member();
begin
  if not exists (select 1 from crm.reg_entry where id = p_entry_id) then perform private.raise_err('CR404', 'not_found', 'entry ' || p_entry_id); end if;
  return jsonb_build_object('sales', private.sales_json(p_entry_id), 'plan', (select private.plan_json(p) from crm.lead_plan p where p.entry_id = p_entry_id),
    'draft', exists (select 1 from crm.message m where m.entry_id = p_entry_id and m.status in ('draft', 'sending', 'failed')),
    'lastSent', (select jsonb_build_object('to', m.to_addr, 'subject', m.subject, 'at', m.sent_at) from crm.message m where m.id = private.last_sent(p_entry_id, null)));
end $$;

create or replace function private.clean_needs(p_needs jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  k text;
  r jsonb := '{}';
begin
  if jsonb_typeof(p_needs) is distinct from 'object' then perform private.raise_err('CR422', 'invalid_payload', 'needs must be an object'); end if;
  for k in select jsonb_object_keys(p_needs) loop
    if k not in ('person', 'check', 'loss', 'reminders', 'programs', 'system') then perform private.raise_err('CR422', 'invalid_payload', 'needs: unknown field ' || left(k, 40)); end if;
    r := r || jsonb_build_object(k, private.patch_text(p_needs, k, 500));
  end loop;
  return r;
end $$;

-- p_patch: any of segment, brief, needs (its own fields are merged; null clears one), offerMonthly, offerSetup, offerAt, offerNote, lostReason
create or replace function api.sales_set(p_entry_id int, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me  smallint := private.require_member();
  s     crm.lead_sales;
  v_bad text;
begin
  if jsonb_typeof(p_patch) is distinct from 'object' then perform private.raise_err('CR422', 'invalid_payload', 'patch must be an object'); end if;
  select k into v_bad from jsonb_object_keys(p_patch) k where k not in ('segment', 'brief', 'needs', 'offerMonthly', 'offerSetup', 'offerAt', 'offerNote', 'lostReason') limit 1;
  if v_bad is not null then perform private.raise_err('CR422', 'invalid_payload', 'unknown field ' || left(v_bad, 40)); end if;
  if coalesce(p_patch ->> 'offerMonthly', '0') !~ '^\d{1,7}$' or coalesce(p_patch ->> 'offerSetup', '0') !~ '^\d{1,7}$' then perform private.raise_err('CR422', 'invalid_payload', 'amounts are whole numbers from 0'); end if;
  if coalesce(p_patch ->> 'segment', 'other') not in ('center_poz', 'poz', 'center', 'network', 'other')
     or coalesce(p_patch ->> 'lostReason', 'other') not in ('price', 'no_need', 'timing', 'competitor', 'no_answer', 'other') then perform private.raise_err('CR422', 'invalid_payload', 'segment or lostReason'); end if;
  perform private.ensure_lead(p_entry_id, v_me);
  insert into crm.lead_sales (entry_id) values (p_entry_id) on conflict (entry_id) do nothing;
  select * into s from crm.lead_sales where entry_id = p_entry_id for update;
  if p_patch ? 'segment' then s.segment := p_patch ->> 'segment'; end if;
  if p_patch ? 'brief' then s.brief := private.patch_text(p_patch, 'brief', 4000); end if;
  if p_patch ? 'needs' then s.needs := jsonb_strip_nulls(s.needs || private.clean_needs(p_patch -> 'needs')); end if;
  if p_patch ? 'offerMonthly' then s.offer_monthly := (p_patch ->> 'offerMonthly')::int; end if;
  if p_patch ? 'offerSetup' then s.offer_setup := (p_patch ->> 'offerSetup')::int; end if;
  if p_patch ? 'offerAt' then s.offer_at := (p_patch ->> 'offerAt')::date; end if;
  if p_patch ? 'offerNote' then s.offer_note := private.patch_text(p_patch, 'offerNote', 2000); end if;
  if p_patch ? 'lostReason' then s.lost_reason := p_patch ->> 'lostReason'; end if;
  update crm.lead_sales set segment = s.segment, brief = s.brief, needs = s.needs, offer_monthly = s.offer_monthly, offer_setup = s.offer_setup, offer_at = s.offer_at,
    offer_note = s.offer_note, lost_reason = s.lost_reason, updated_at = now(), updated_by = v_me where entry_id = p_entry_id;
  return private.sales_json(p_entry_id);
end $$;

-- "Dziś": who waits for an answer and which steps of the plan are due (mine: I am the lead's owner, or I started the plan and it has none)
create or replace function api.work_today() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_member();
begin
  return (
    with due as (
      select p.entry_id, p.due_at from crm.lead_plan p join crm.lead l on l.entry_id = p.entry_id join crm.reg_entry e on e.id = p.entry_id
      where p.state = 'active' and p.due_at <= private.today() and e.in_register and coalesce(l.owner_id, p.started_by) = v_me),
    ans as (select m.* from crm.message m join crm.lead l on l.entry_id = m.entry_id where m.status = 'new' and coalesce(l.owner_id, v_me) = v_me)
    select jsonb_build_object(
      'answers', (select coalesce(jsonb_agg(private.message_json(m) order by m.id), '[]') from (select * from ans order by id limit 50) m),
      'plan', (select coalesce(jsonb_agg(jsonb_build_object('row', private.lead_row(e, l), 'segment', private.lead_segment(e.id), 'plan', private.plan_json(p),
                 'draft', exists (select 1 from crm.message m where m.entry_id = e.id and m.status in ('draft', 'sending', 'failed'))) order by d.due_at, p.step desc, e.id), '[]')
               from (select * from due order by due_at, entry_id limit 100) d join crm.lead_plan p on p.entry_id = d.entry_id
               join crm.reg_entry e on e.id = d.entry_id join crm.lead l on l.entry_id = d.entry_id),
      'counts', jsonb_build_object('answers', (select count(*) from ans), 'plan', (select count(*) from due),
        'drafts', (select count(*) from crm.message where status in ('draft', 'failed')))));
end $$;

-- The funnel: leads somebody works on. p_days: how far back the counts of messages and ended plans go.
create or replace function api.funnel(p_list_id int, p_owner_id smallint, p_days int) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me    smallint := private.require_member();
  v_since timestamptz := now() - make_interval(days => coalesce(p_days, 90));
  v_ids   int[];
  v_stuck int[];
begin
  if coalesce(p_days, 90) not between 1 and 3650 then perform private.raise_err('CR422', 'invalid_payload', 'days 1..3650'); end if;
  select coalesce(array_agg(l.entry_id), '{}') into v_ids from crm.lead l
  where (p_owner_id is null or l.owner_id = p_owner_id)
    and (p_list_id is null or exists (select 1 from crm.list_member m where m.list_id = p_list_id and m.entry_id = l.entry_id))
    and (p_list_id is not null or l.status_id <> private.default_status() or l.owner_id is not null or l.last_contact_at is not null or l.next_step_at is not null
         or exists (select 1 from crm.lead_plan p where p.entry_id = l.entry_id) or exists (select 1 from crm.lead_sales s where s.entry_id = l.entry_id));
  select coalesce(array_agg(l.entry_id order by l.last_contact_at nulls first, l.entry_id), '{}') into v_stuck
  from crm.lead l join crm.lead_status s on s.id = l.status_id
  where l.entry_id = any (v_ids) and s.stage = 'open' and not l.dnc and l.next_step_at is null
    and not exists (select 1 from crm.lead_plan p where p.entry_id = l.entry_id and p.state = 'active')
    and not exists (select 1 from crm.task t where t.entry_id = l.entry_id and t.done_at is null)
    and not exists (select 1 from crm.message m where m.entry_id = l.entry_id and m.status in ('new', 'draft', 'sending', 'failed'));
  return jsonb_build_object(
    'total', cardinality(v_ids),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('statusId', x.status_id, 'leads', x.n, 'monthly', x.monthly, 'setup', x.setup)), '[]') from (
        select l.status_id, count(*) as n, coalesce(sum(s.offer_monthly), 0) as monthly, coalesce(sum(s.offer_setup), 0) as setup
        from crm.lead l left join crm.lead_sales s on s.entry_id = l.entry_id where l.entry_id = any (v_ids) group by l.status_id) x),
    'segments', (select coalesce(jsonb_agg(jsonb_build_object('segment', x.seg, 'leads', x.n, 'contacted', x.contacted, 'answered', x.answered) order by x.n desc), '[]') from (
        select private.lead_segment(l.entry_id) as seg, count(*) as n,
          count(*) filter (where exists (select 1 from crm.activity a where a.entry_id = l.entry_id and a.type in ('email', 'sms', 'call', 'meeting') and a.outcome <> 'odbity')) as contacted,
          count(*) filter (where exists (select 1 from crm.activity a where a.entry_id = l.entry_id and a.outcome in ('odpowiedz', 'rozmowa', 'odbyte'))) as answered
        from crm.lead l where l.entry_id = any (v_ids) group by 1) x),
    'plan', (select coalesce(jsonb_agg(jsonb_build_object('step', x.step, 'name', private.sales_plan() -> 'steps' -> (x.step - 1) ->> 'name', 'leads', x.n, 'due', x.due) order by x.step), '[]') from (
        select p.step, count(*) as n, count(*) filter (where p.due_at <= private.today()) as due from crm.lead_plan p where p.entry_id = any (v_ids) and p.state = 'active' group by p.step) x),
    'ended', (select coalesce(jsonb_object_agg(x.reason, x.n), '{}') from (
        select p.reason, count(*) as n from crm.lead_plan p where p.entry_id = any (v_ids) and p.state <> 'active' and p.ended_at >= v_since group by p.reason) x),
    'lost', (select coalesce(jsonb_object_agg(x.r, x.n), '{}') from (
        select coalesce(s.lost_reason, 'unknown') as r, count(*) as n from crm.lead l join crm.lead_status t on t.id = l.status_id and t.stage = 'lost'
        left join crm.lead_sales s on s.entry_id = l.entry_id where l.entry_id = any (v_ids) group by 1) x),
    -- an answer counts for the last e-mail sent before it
    'templates', (select coalesce(jsonb_agg(jsonb_build_object('name', t.name, 'sent', x.sent, 'answered', x.answered, 'bounced', x.bounced) order by x.sent desc, t.name), '[]') from (
        select a.template_id, count(*) as sent, count(*) filter (where n.outcome = 'odpowiedz') as answered, count(*) filter (where n.outcome = 'odbity') as bounced
        from crm.activity a left join lateral (select b.outcome from crm.activity b where b.entry_id = a.entry_id and b.type = 'email' and b.outcome is not null and b.id > a.id order by b.id limit 1) n on true
        where a.template_id is not null and a.type = 'email' and a.outcome = 'wyslano' and a.occurred_at >= v_since and a.entry_id = any (v_ids) group by a.template_id) x
      join crm.template t on t.id = x.template_id),
    'stuckCount', cardinality(v_stuck),
    'stuck', private.lead_rows(v_stuck[1:50]));
end $$;

create or replace function private.public_settings() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'staleDays', private.setting_int('ui.staleDays', 35),
    'valMinConfidence', private.min_conf(),
    'smsDiacritics', coalesce((select value #>> '{}' from crm.app_setting where key = 'sms.diacritics'), 'keep'),
    'plan', private.sales_plan())
$$;

-- Messages: written by a person in the CRM, follow-ups in the same conversation, the template --------------------------------------------
-- An e-mail a person writes on the card and sends through the connected mailbox (then message_claim). {to, subject, body, templateId, followUp}
create or replace function api.message_new(p_entry_id int, p_message jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_member();
  v_to text := private.normalize_email(p_message ->> 'to');
  v_id int;
begin
  if not coalesce(private.email_valid(v_to), false) then perform private.raise_err('CR422', 'bad_address', 'the recipient address is not valid'); end if;
  if private.patch_text(p_message, 'subject', 500) is null or private.patch_text(p_message, 'body', 5000) is null then perform private.raise_err('CR422', 'invalid_payload', 'subject and body are required'); end if;
  if not exists (select 1 from crm.mailbox) then perform private.raise_err('CR422', 'no_mailbox', 'no mailbox is connected'); end if;
  if exists (select 1 from crm.lead where entry_id = p_entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
  perform private.ensure_lead(p_entry_id, v_me);
  insert into crm.message (entry_id, kind, direction, status, to_addr, subject, body, template_id, reply_to, created_by)
  values (p_entry_id, 'email', 'out', 'draft', v_to, private.patch_text(p_message, 'subject', 500), private.patch_text(p_message, 'body', 5000),
    (select t.id from crm.template t where t.id = (p_message ->> 'templateId')::int),
    case when coalesce((p_message ->> 'followUp')::boolean, false) then private.last_sent(p_entry_id, v_to) end, v_me) returning id into v_id;
  return jsonb_build_object('id', v_id);
end $$;

-- what the function needs to send a claimed message. followUp: another e-mail after our own last one, in the same conversation
create or replace function private.mail_json(m crm.message) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', m.id, 'to', m.to_addr, 'subject', m.subject, 'fromName', c ->> 'fromName',
    'body', m.body || case when c ->> 'signature' <> '' then E'\n\n' || (c ->> 'signature') else '' end,
    'threadId', r.thread_id, 'inReplyTo', r.rfc_id, 'replyGmailId', r.gmail_id, 'auto', m.auto, 'followUp', coalesce(r.direction = 'out', false))
  from private.bot_config() c left join crm.message r on r.id = m.reply_to
    and (r.direction = 'in' or lower(r.to_addr) = lower(m.to_addr)) $$; -- a follow-up corrected to another address starts a new conversation

create or replace function private.message_json(m crm.message) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', m.id, 'entryId', m.entry_id, 'entryName', e.name, 'miasto', e.miasto, 'kind', m.kind, 'direction', m.direction,
    'status', m.status, 'from', m.from_addr, 'to', m.to_addr, 'subject', m.subject, 'body', m.body, 'note', m.note, 'tag', m.tag, 'auto', m.auto,
    'replyTo', m.reply_to, 'threadId', m.thread_id, 'createdBy', m.created_by, 'createdAt', m.created_at, 'decidedBy', m.decided_by,
    'decidedAt', m.decided_at, 'sentAt', m.sent_at, 'error', m.error,
    'answers', case when m.direction = 'out' then (select r.body from crm.message r where r.id = m.reply_to and r.direction = 'in') end)
  from crm.reg_entry e where e.id = m.entry_id $$;

create or replace function private.message_activity(m crm.message, p_outcome text, p_by smallint) returns void
language plpgsql set search_path = '' as $$
begin
  perform private.ensure_lead(m.entry_id, p_by);
  insert into crm.activity (entry_id, type, outcome, contact_value, subject, body, template_id, created_by)
  values (m.entry_id, m.kind, p_outcome, case when m.direction = 'in' then m.from_addr else m.to_addr end, m.subject, m.body, m.template_id, p_by);
  if p_outcome <> 'odbity' then
    update crm.lead set last_contact_at = now(), version = version + 1, updated_at = now(), updated_by = p_by where entry_id = m.entry_id;
  end if;
end $$;

-- Clawbot ------------------------------------------------------------------------------------------------------------------------------
-- Leads of the bot's list whose e-mail or SMS step is due and has no message waiting for a person. Calls belong to people.
create or replace function private.bot_plan_due() returns int[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(p.entry_id order by p.due_at, p.entry_id), '{}') from crm.lead_plan p join crm.list_member lm on lm.entry_id = p.entry_id and lm.list_id = private.bot_list()
  where p.state = 'active' and p.due_at <= private.today() and private.plan_kind(p.step) in ('email', 'sms')
    and not exists (select 1 from crm.message m where m.entry_id = p.entry_id and m.status in ('draft', 'sending', 'failed', 'new')) $$;

create or replace function private.bot_lead_short(p_entry int) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('id', e.id, 'name', e.name, 'city', e.miasto,
    'status', private.status_name(coalesce(l.status_id, private.default_status())), 'nextStepAt', l.next_step_at, 'nextStepNote', l.next_step_note,
    'lastContactAt', l.last_contact_at, 'doNotContact', case when l.dnc then true end, 'leftRegister', case when not e.in_register then true end,
    'segment', private.lead_segment(e.id),
    'contactPlan', (select jsonb_build_object('step', p.step, 'do', private.plan_json(p) -> 'kind', 'name', private.plan_json(p) -> 'name', 'template', private.plan_json(p) -> 'template',
                      'dueAt', p.due_at, 'problem', p.problem) from crm.lead_plan p where p.entry_id = e.id and p.state = 'active'),
    'onMyList', exists (select 1 from crm.list_member lm where lm.list_id = private.bot_list() and lm.entry_id = e.id)))
  from crm.reg_entry e left join crm.lead l on l.entry_id = e.id where e.id = p_entry $$;

create or replace function api.bot_status() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_bot();
  c    jsonb := private.bot_config();
begin
  delete from crm.bot_log where at < now() - interval '180 days';
  return jsonb_build_object('now', to_char(now() at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI'),
    'rules', c ->> 'rules', 'autonomy', c ->> 'autonomy', 'sendingHours', (c ->> 'hoursFrom') || ':00-' || (c ->> 'hoursTo') || ':00' || case when (c ->> 'workdays')::boolean then ' Mon-Fri' else '' end,
    'changesLeftToday', greatest(0, (c ->> 'changesPerDay')::int - private.bot_changes_today()),
    'emailsLeftToday', greatest(0, (c ->> 'sendsPerDay')::int - private.sends_today()),
    'mailbox', (select address from crm.mailbox),
    'myList', (select jsonb_build_object('name', li.name, 'leads', (select count(*) from crm.list_member x where x.list_id = li.id)) from crm.list li where li.id = private.bot_list()),
    'contactPlan', (select jsonb_agg(jsonb_build_object('step', s.n, 'do', s.x ->> 'kind', 'name', s.x ->> 'name', 'workingDaysAfterPrevious', s.x -> 'days') order by s.n) from jsonb_array_elements(private.sales_plan() -> 'steps') with ordinality s(x, n)),
    'planStepsDueForYou', cardinality(private.bot_plan_due()),
    'waitingFromLeads', (select count(*) from crm.message m where m.status = 'new'),
    'draftsWaitingForApproval', (select count(*) from crm.message m where m.status = 'draft'),
    'rejectedDrafts', (select coalesce(jsonb_agg(jsonb_build_object('leadId', m.entry_id, 'subject', m.subject, 'reason', m.error) order by m.id desc), '[]')
                       from (select * from crm.message where status = 'rejected' and created_by = v_me and decided_by is not null and decided_at > now() - interval '7 days' order by id desc limit 10) m),
    'myTasks', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', t.id, 'leadId', t.entry_id, 'title', t.title, 'note', t.note, 'dueDate', t.due_date)) order by t.due_date, t.id), '[]')
                from (select * from crm.task where assignee_id = v_me and done_at is null order by due_date, id limit 50) t),
    'statuses', (select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'stage', s.stage) order by s.sort) from crm.lead_status s where s.active),
    'people', (select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name) order by p.id) from crm.team_member p where p.active and p.role <> 'bot'),
    'templates', (select coalesce(jsonb_agg(jsonb_build_object('kind', t.kind, 'name', t.name, 'subject', t.subject, 'body', t.body) order by t.kind, t.sort), '[]') from crm.template t where t.active));
end $$;

-- p_query {text, city, statusId, nextStepDue, planDue, onList (default true)}; contact data is only on the card (bot_lead).
create or replace function api.bot_search(p_query jsonb, p_offset int) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me   smallint := private.require_bot();
  v_f    jsonb := '{}';
  v_on   boolean := coalesce((p_query ->> 'onList')::boolean, true);
  v_rows jsonb;
begin
  if p_offset is null or p_offset not between 0 and 1000 then perform private.raise_err('CR422', 'invalid_payload', 'offset must be 0..1000; narrow the search instead'); end if;
  if v_on then
    if private.bot_list() is null then perform private.raise_err('CR403', 'bot_no_list', 'the owner has not chosen a list for the bot'); end if;
    v_f := v_f || jsonb_build_object('listId', private.bot_list(), 'inRegister', 'all');
  end if;
  if private.patch_text(p_query, 'text', 200) is not null then v_f := v_f || jsonb_build_object('q', p_query ->> 'text'); end if;
  if private.patch_text(p_query, 'city', 100) is not null then v_f := v_f || jsonb_build_object('miasto', p_query ->> 'city'); end if;
  if p_query ->> 'statusId' is not null then v_f := v_f || jsonb_build_object('status', jsonb_build_array(p_query -> 'statusId')); end if;
  if coalesce((p_query ->> 'nextStepDue')::boolean, false) then v_f := v_f || '{"nextStep": "due"}'; end if;
  if coalesce((p_query ->> 'planDue')::boolean, false) then
    if cardinality(private.bot_plan_due()) = 0 then return '{"leads": [], "more": false}'; end if;
    v_f := v_f || jsonb_build_object('entryIds', private.bot_plan_due());
  end if;
  v_rows := api.leads_search(v_f, null, p_offset, 50) -> 'rows';
  return jsonb_build_object('leads', (select coalesce(jsonb_agg(private.bot_lead_short((x ->> 'id')::int) order by n), '[]') from jsonb_array_elements(v_rows) with ordinality as t(x, n)),
    'more', jsonb_array_length(v_rows) = 50);
end $$;

-- What the bot reads about a lead; amounts of an offer stay with people.
create or replace function api.bot_lead(p_entry_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_bot();
  e    crm.reg_entry;
  l    crm.lead;
  s    crm.lead_sales;
begin
  perform private.bot_check_lead(p_entry_id);
  select * into e from crm.reg_entry where id = p_entry_id;
  select * into l from crm.lead where entry_id = p_entry_id;
  select * into s from crm.lead_sales where entry_id = p_entry_id;
  return private.bot_lead_short(p_entry_id) || jsonb_strip_nulls(jsonb_build_object(
    'type', case e.entity_type when 1 then 'company' when 2 then 'sole trader with a facility' when 3 then 'public body' when 4 then 'individual practice' else 'group practice' end,
    'nip', e.nip, 'www', e.www, 'postcode', e.kod, 'units', e.nk, 'clinics', e.nz,
    'shortName', l.short_name, 'owner', case when l.owner_id is not null then private.member_name(l.owner_id) end, 'doNotContactReason', l.dnc_reason,
    'tags', (select jsonb_agg(t.name order by t.name) from crm.tag t where t.id = any (l.tags)),
    'emails', to_jsonb(private.lead_emails(p_entry_id)), 'phones', to_jsonb(private.lead_phones(p_entry_id)),
    'contactPeople', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name', c.person_name, 'role', c.person_role, 'contact', c.value, 'note', c.note)) order by c.id)
                      from crm.lead_contact c where c.entry_id = p_entry_id and c.person_name is not null and c.status <> 'invalid'),
    'otherEntriesOfThisCompany', (select nullif(count(*), 0) from crm.reg_entry x where x.account_key = e.account_key and x.id <> e.id),
    'knownBeforeContact', s.brief, 'needs', nullif(s.needs, '{}'), 'offerSentAt', s.offer_at,
    'openTasks', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', t.id, 'title', t.title, 'note', t.note, 'dueDate', t.due_date, 'for', private.member_name(t.assignee_id))) order by t.due_date)
                  from crm.task t where t.entry_id = p_entry_id and t.done_at is null),
    'history', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at', a.occurred_at, 'type', a.type, 'result', a.outcome, 'by', private.member_name(a.created_by),
                  'subject', a.subject, 'text', left(a.body, 1000))) order by a.occurred_at desc)
                from (select * from crm.activity where entry_id = p_entry_id order by occurred_at desc limit 30) a),
    'messages', (select jsonb_agg(private.bot_message(m) order by m.id desc) from (select * from crm.message where entry_id = p_entry_id order by id desc limit 20) m)));
end $$;

-- What the lead said about its needs: any of person, check, loss, reminders, programs, system. Given fields replace the earlier text.
create or replace function api.bot_needs(p_entry_id int, p_needs jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_bot();
  v_needs jsonb := jsonb_strip_nulls(private.clean_needs(p_needs));
begin
  perform private.bot_check_lead(p_entry_id);
  if v_needs = '{}' then perform private.raise_err('CR422', 'invalid_payload', 'nothing to record'); end if;
  perform private.bot_change(v_me, 'needs', p_entry_id, (select string_agg(value, '; ') from jsonb_each_text(v_needs)));
  perform private.ensure_lead(p_entry_id, v_me);
  insert into crm.lead_sales as s (entry_id, needs, updated_by) values (p_entry_id, v_needs, v_me)
  on conflict (entry_id) do update set needs = s.needs || excluded.needs, updated_at = now(), updated_by = v_me;
  return (select needs from crm.lead_sales where entry_id = p_entry_id);
end $$;

-- A message to a lead: {kind, to, subject, body, note, replyTo, followUp, templateName}. It becomes a draft for a person, or is claimed for
-- sending at once when the owner allows it: autonomy 'replies' = answers to a lead's e-mail, 'all' = also first e-mails and follow-ups. An SMS
-- is always a draft. followUp = another e-mail in the conversation the lead has not answered.
create or replace function api.bot_message(p_entry_id int, p_message jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me   smallint := private.require_bot();
  v_kind text := p_message ->> 'kind';
  v_aut  text := private.bot_config() ->> 'autonomy';
  v_auto boolean;
  r      crm.message; -- the lead's message being answered
  f      crm.message; -- our own message being followed up
  m      crm.message;
begin
  perform private.bot_check_lead(p_entry_id);
  if coalesce(v_kind, '') not in ('email', 'sms') then perform private.raise_err('CR422', 'invalid_payload', 'kind must be email or sms'); end if;
  if exists (select 1 from crm.lead where entry_id = p_entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
  m.entry_id := p_entry_id; m.kind := v_kind;
  m.subject := private.patch_text(p_message, 'subject', 500);
  m.body := private.patch_text(p_message, 'body', 5000);
  m.note := private.patch_text(p_message, 'note', 1000);
  if p_message ->> 'templateName' is not null then
    select t.id into m.template_id from crm.template t where t.kind = v_kind and t.name = p_message ->> 'templateName';
    if not found then perform private.raise_err('CR422', 'invalid_payload', 'no template with this name and kind'); end if;
  end if;
  if coalesce((p_message ->> 'followUp')::boolean, false) then
    if v_kind <> 'email' or p_message ->> 'replyTo' is not null then perform private.raise_err('CR422', 'invalid_payload', 'followUp is for an e-mail without replyTo'); end if;
    select * into f from crm.message where id = private.last_sent(p_entry_id, private.normalize_email(p_message ->> 'to'));
    if not found then perform private.raise_err('CR404', 'not_found', 'no earlier e-mail sent from the CRM to follow up; write a new one'); end if;
    m.reply_to := f.id;
    m.subject := left(case when f.subject ~* '^re:' then f.subject else 'Re: ' || coalesce(f.subject, '') end, 500);
  end if;
  if p_message ->> 'replyTo' is not null then
    select * into r from crm.message where id = (p_message ->> 'replyTo')::int and direction = 'in' and entry_id = p_entry_id for update;
    if not found or v_kind <> 'email' then perform private.raise_err('CR404', 'not_found', 'no message of this lead to answer'); end if;
    if exists (select 1 from crm.message x where x.thread_id = r.thread_id and x.direction = 'in' and x.id > r.id and x.tag is null) then
      perform private.raise_err('CR409', 'newer_message', 'the lead has written again since; read the inbox first');
    end if;
    m.reply_to := r.id;
    m.to_addr := private.normalize_email(r.from_addr);
    m.subject := left(coalesce(m.subject, case when r.subject ~* '^re:' then r.subject else 'Re: ' || coalesce(r.subject, '') end), 500);
  elsif v_kind = 'email' then
    m.to_addr := coalesce(private.normalize_email(p_message ->> 'to'), lower(f.to_addr), (private.lead_emails(p_entry_id))[1]);
    if m.to_addr is null or not m.to_addr = any (private.lead_emails(p_entry_id)) then
      perform private.raise_err('CR422', 'unknown_address', 'the address must be one of the lead''s addresses');
    end if;
  else
    select p into m.to_addr from unnest(private.lead_phones(p_entry_id)) with ordinality as t(p, n)
    where p_message ->> 'to' is null or private.nine_digits(p) = private.nine_digits(p_message ->> 'to') order by n limit 1;
    if m.to_addr is null then perform private.raise_err('CR422', 'unknown_address', 'the number must be one of the lead''s numbers'); end if;
    m.subject := null;
  end if;
  if m.body is null or (v_kind = 'email' and m.subject is null) then perform private.raise_err('CR422', 'invalid_payload', 'body, and for an e-mail subject, are required'); end if;

  v_auto := v_kind = 'email' and (v_aut = 'all' or (v_aut = 'replies' and r.id is not null)) and r.tag is null
            and not (r.id is not null and exists (select 1 from crm.message x where x.reply_to = r.id and x.direction = 'out' and x.status in ('sending', 'sent')));
  perform private.bot_change(v_me, case when v_auto then 'sent' else 'draft' end, p_entry_id, concat_ws(': ', case v_kind when 'sms' then 'SMS' else 'e-mail' end, coalesce(m.subject, m.body)));
  if v_auto then perform private.send_check(m, true); end if;

  -- one waiting draft per lead and kind: a new text replaces the bot's earlier one
  update crm.message x set to_addr = m.to_addr, subject = m.subject, body = m.body, note = m.note, reply_to = m.reply_to, template_id = m.template_id, created_at = now(), error = null
  where x.id = (select d.id from crm.message d where d.entry_id = p_entry_id and d.kind = v_kind and d.status = 'draft' and d.created_by = v_me order by d.id desc limit 1 for update)
  returning x.id into m.id;
  if not found then
    insert into crm.message (entry_id, kind, direction, status, to_addr, subject, body, note, reply_to, template_id, created_by)
    values (p_entry_id, v_kind, 'out', 'draft', m.to_addr, m.subject, m.body, m.note, m.reply_to, m.template_id, v_me) returning id into m.id;
  end if;
  update crm.message set status = 'handled' where id = r.id and status = 'new';
  if v_auto then
    update crm.message set status = 'sending', auto = true, decided_by = null, decided_at = now(), from_addr = (select address from crm.mailbox) where id = m.id;
  end if;
  select * into m from crm.message where id = m.id;
  return jsonb_build_object('id', m.id, 'state', m.status) || case when v_auto then jsonb_build_object('mail', private.mail_json(m)) else '{}'::jsonb end;
end $$;

-- Backup --------------------------------------------------------------------------------------------------------------------------------
-- The two tables of this file and the setting 'sales.plan'; every other table goes on to the functions of 20261115101200.
alter function private.backup_sql(text) rename to backup_sql_base;
create or replace function private.backup_sql(p_table text) returns text
language sql immutable set search_path = '' as $$
  select case p_table
    when 'lead_sales' then 'select jsonb_build_object(''regKey'', private.reg_key(e), ''segment'', x.segment, ''brief'', x.brief, ''needs'', x.needs, ''offerMonthly'', x.offer_monthly, ''offerSetup'', x.offer_setup, ''offerAt'', x.offer_at, ''offerNote'', x.offer_note, ''lostReason'', x.lost_reason) from (select * from crm.lead_sales order by entry_id offset $1 limit $2) x join crm.reg_entry e on e.id = x.entry_id'
    when 'lead_plan' then 'select jsonb_build_object(''regKey'', private.reg_key(e), ''state'', x.state, ''step'', x.step, ''dueAt'', x.due_at, ''tries'', x.tries, ''problem'', x.problem, ''reason'', x.reason, ''startedAt'', x.started_at, ''startedBy'', private.member_email(x.started_by), ''endedAt'', x.ended_at) from (select * from crm.lead_plan order by entry_id offset $1 limit $2) x join crm.reg_entry e on e.id = x.entry_id'
    else private.backup_sql_base(p_table) end $$;

alter function api.backup_restore(text, jsonb) rename to backup_restore_base;
alter function api.backup_restore_base(text, jsonb) set schema private;
create or replace function api.backup_restore(p_table text, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '55s' as $$
declare
  v_me   smallint := private.require_owner();
  v_all  int;
  v_ok   int;
  v_ins  int;
begin
  if p_table = 'app_setting' and jsonb_typeof(p_rows) = 'array' then
    insert into crm.app_setting (key, value) select x ->> 'key', x -> 'value' from jsonb_array_elements(p_rows) x
    where x ->> 'key' = 'sales.plan' and jsonb_typeof(x #> '{value,steps}') = 'array' and jsonb_typeof(x #> '{value,finish}') = 'object' on conflict do nothing;
  end if;
  if p_table is null or p_table not in ('lead_sales', 'lead_plan') then return private.backup_restore_base(p_table, p_rows); end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then perform private.raise_err('CR422', 'invalid_payload', 'rows must be an array'); end if;
  v_all := jsonb_array_length(p_rows);
  if v_all > 5000 then perform private.raise_err('CR413', 'too_many_rows', 'more than 5000 rows'); end if;
  if p_table = 'lead_sales' then
    select count(*) into v_ok from jsonb_array_elements(p_rows) x where private.entry_id_by_reg_key(x ->> 'regKey') is not null;
    insert into crm.lead_sales (entry_id, segment, brief, needs, offer_monthly, offer_setup, offer_at, offer_note, lost_reason)
    select private.entry_id_by_reg_key(x."regKey"), x.segment, x.brief, coalesce(x.needs, '{}'), x."offerMonthly", x."offerSetup", x."offerAt", x."offerNote", x."lostReason"
    from jsonb_to_recordset(p_rows) as x("regKey" text, segment text, brief text, needs jsonb, "offerMonthly" int, "offerSetup" int, "offerAt" date, "offerNote" text, "lostReason" text)
    where private.entry_id_by_reg_key(x."regKey") is not null on conflict do nothing;
  else
    select count(*) into v_ok from jsonb_array_elements(p_rows) x where private.entry_id_by_reg_key(x ->> 'regKey') is not null and exists (select 1 from crm.team_member m where m.email = lower(x ->> 'startedBy'));
    insert into crm.lead_plan (entry_id, state, step, due_at, tries, problem, reason, started_at, started_by, ended_at)
    select private.entry_id_by_reg_key(x."regKey"), x.state, x.step, x."dueAt", coalesce(x.tries, 0), x.problem, x.reason, coalesce(x."startedAt", now()), m.id, x."endedAt"
    from jsonb_to_recordset(p_rows) as x("regKey" text, state text, step smallint, "dueAt" date, tries smallint, problem text, reason text, "startedAt" timestamptz, "startedBy" text, "endedAt" timestamptz)
    join crm.team_member m on m.email = lower(x."startedBy") where private.entry_id_by_reg_key(x."regKey") is not null on conflict do nothing;
  end if;
  get diagnostics v_ins = row_count;
  return jsonb_build_object('inserted', v_ins, 'skipped', v_ok - v_ins, 'unresolved', v_all - v_ok);
exception when invalid_text_representation or invalid_datetime_format or numeric_value_out_of_range or datetime_field_overflow
            or check_violation or foreign_key_violation or not_null_violation or string_data_right_truncation then
  perform private.raise_err('CR422', 'invalid_payload', 'a backup row has a value the table does not accept (' || sqlerrm || ')');
  return null;
end $$;

select private.apply_api_grants();
