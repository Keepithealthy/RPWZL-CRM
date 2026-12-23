-- The owner's control over Claude (SPEC 4.7a; CONTRACT 5a): which model assesses, how thoroughly, the size of a trial and the
-- owner's own rules. Every run keeps the settings it was made with, so runs can be compared by cost and by how often they agreed
-- with the team; a run can be repeated on the same items with other settings.

alter table crm.ai_run
  add column effort    text check (length(effort) <= 10),
  add column rules     text check (length(rules) <= 4000),
  add column repeat_of int;
-- Every run so far was made with effort 'medium' and the built-in instruction, which are the defaults below, so its answers stay valid.
update crm.ai_run set effort = 'medium' where effort is null and model is not null;

create or replace function private.ai_config() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('model', 'claude-opus-5-6', 'effort', 'medium', 'trialItems', 200, 'rules', '')
      || coalesce((select value from crm.app_setting where key = 'ai.config'), '{}'::jsonb) $$;

-- Was the run made with the present model, effort and rules? Only such answers may be approved automatically.
create or replace function private.ai_run_current(p_run int) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from crm.ai_run r, private.ai_config() c where r.id = p_run and r.model is not distinct from c ->> 'model'
    and r.effort is not distinct from c ->> 'effort' and r.rules is not distinct from nullif(c ->> 'rules', '')) $$;

-- With another model, effort or other rules the measured agreement no longer holds, so automatic approval is switched off.
create or replace function api.ai_config_set(p_config jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_owner();
  v_rules text := private.patch_text(p_config, 'rules', 4000);
  v_items text := p_config ->> 'trialItems';
  v_old   jsonb := private.ai_config();
begin
  -- the list of models lives in the app (app/api/_claude.ts); here only the shape is checked
  if jsonb_typeof(p_config) is distinct from 'object' or coalesce(p_config ->> 'model', '') !~ '^claude-[a-z0-9-]{3,50}$'
     or coalesce(p_config ->> 'effort', '') not in ('low', 'medium', 'high', 'xhigh', 'max')
     or coalesce(v_items, '') !~ '^\d{1,3}$' or v_items::int not between 10 and 500 then
    perform private.raise_err('CR422', 'invalid_payload', 'model, effort low..max and trialItems 10..500 are required');
  end if;
  insert into crm.app_setting (key, value, updated_by)
  values ('ai.config', jsonb_build_object('model', p_config ->> 'model', 'effort', p_config ->> 'effort', 'trialItems', v_items::int, 'rules', coalesce(v_rules, '')), v_me)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = v_me;
  if v_old - 'trialItems' <> private.ai_config() - 'trialItems' then
    delete from crm.app_setting where key = 'val.aiThreshold';
  end if;
  return private.ai_config();
end $$;

-- Items that both Claude and a person have decided on, with whether they agree. A decision made by ai_apply is not a person's.
create or replace function private.ai_human()
returns table (run_id int, item int, confidence smallint, agreed boolean) language sql stable set search_path = '' as $$
  select a.run_id, a.item, min(a.confidence), bool_and(p.status = case a.verdict when 'accept' then 1 else 2 end)
  from crm.ai_assessment a join crm.val_proposal p on p.id = a.proposal_id
  where a.status = 1 and a.verdict <> 'unsure' and p.status in (1, 2) and a.subject_md5 = private.ai_subject_proposal(p)
    and not exists (select 1 from crm.ai_assessment c where c.proposal_id = p.id and c.applied_at = p.decided_at)
  group by a.run_id, a.item
  union all
  select a.run_id, a.item, a.confidence, l.validation = case a.verdict when 'accept' then 2 else 3 end
  from crm.ai_assessment a join crm.lead l on l.entry_id = a.entry_id join crm.reg_entry e on e.id = a.entry_id
  where a.status = 1 and a.verdict <> 'unsure' and l.validation in (2, 3) and a.subject_md5 = private.ai_subject_entry(e)
    and not exists (select 1 from crm.ai_assessment c where c.entry_id = l.entry_id and c.applied_at = l.validated_at) $$;

-- Settings and the last 30 runs.
create or replace function api.ai_config_get() returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare v_me smallint := private.require_owner();
begin
  return (with h as materialized (select x.run_id, count(*) as checked, count(*) filter (where x.agreed) as agreed from private.ai_human() x group by x.run_id)
    select jsonb_build_object('config', private.ai_config(), 'runs', coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'status', r.status, 'trial', r.trial, 'model', r.model, 'effort', r.effort, 'rules', r.rules, 'repeatOf', r.repeat_of,
      'items', r.items, 'inputTokens', r.input_tokens, 'outputTokens', r.output_tokens, 'startedAt', r.started_at, 'finishedAt', r.finished_at,
      'startedBy', r.started_by, 'error', r.error, 'checked', coalesce(h.checked, 0), 'agreed', coalesce(h.agreed, 0),
      'verdicts', (select jsonb_build_object('accept', count(distinct a.item) filter (where a.verdict = 'accept'),
                     'reject', count(distinct a.item) filter (where a.verdict = 'reject'), 'unsure', count(distinct a.item) filter (where a.verdict = 'unsure'))
                   from crm.ai_assessment a where a.run_id = r.id and a.status = 1)) order by r.id desc), '[]'))
    from (select * from crm.ai_run order by id desc limit 30) r left join h on h.run_id = r.id);
end $$;

drop function api.ai_claim(boolean, int);
create function api.ai_claim(p_trial boolean, p_limit int, p_repeat_run int default null) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '55s' as $$
declare
  v_me  smallint := private.require_owner();
  v_run int;
  v_n   int;
begin
  if p_trial is null or p_limit is null or p_limit not between 1 and 500 then
    perform private.raise_err('CR422', 'invalid_payload', 'trial and 1 <= limit <= 500 are required');
  end if;
  perform pg_advisory_xact_lock(hashtext('crm.ai_claim'));
  -- a run whose function died before the batch existed releases its items
  update crm.ai_assessment set status = 2 where status = 0 and run_id in
    (select id from crm.ai_run where status = 'preparing' and started_at < now() - interval '10 minutes');
  update crm.ai_run set status = 'failed', finished_at = now(), error = 'not started'
  where status = 'preparing' and started_at < now() - interval '10 minutes';

  insert into crm.ai_run (trial, started_by, repeat_of) values (p_trial, v_me, p_repeat_run) returning id into v_run;
  if p_repeat_run is not null then
    -- the same items under the same numbers, so that two settings can be compared; an item whose data has changed since, that Claude
    -- decided itself or whose account was split is left out. Later decisions of the team are not part of what Claude receives.
    insert into crm.ai_assessment (run_id, item, proposal_id, entry_id, subject_md5)
    select v_run, dense_rank() over (order by a.item), a.proposal_id, a.entry_id, a.subject_md5
    from crm.ai_assessment a left join crm.val_proposal p on p.id = a.proposal_id left join crm.reg_entry e on e.id = a.entry_id
    where a.run_id = p_repeat_run and a.item in (
      select b.item from crm.ai_assessment b left join crm.val_proposal q on q.id = b.proposal_id left join crm.reg_entry f on f.id = b.entry_id
      where b.run_id = p_repeat_run
      group by b.item having bool_and(b.subject_md5 = coalesce(private.ai_subject_proposal(q), private.ai_subject_entry(f)) and b.applied_at is null
        and not (coalesce(q.kind, '') = 'account_check' and q.status = 2)
        and not exists (select 1 from crm.ai_assessment w where w.status = 0 and (w.proposal_id = b.proposal_id or w.entry_id = b.entry_id)))
      order by b.item limit p_limit);
  else
  with cand as (
    select private.ai_queue(p.kind) as q, p.group_key as g, min(case p.kind when 'account_check' then 0 else 1 end) as pre,
           array_agg(p.id) as ids, null::int as entry_id
    from crm.val_proposal p
    where p.status = 0 and p.kind <> 'partner' and p.confidence >= private.min_conf()
    group by 1, 2, private.ai_subject_proposal(p)
    having not bool_and(exists (select 1 from crm.ai_assessment a where a.proposal_id = p.id
                                and (a.status = 0 or (a.status = 1 and a.subject_md5 = private.ai_subject_proposal(p)))))
    union all
    select 'records', e.id::text, 0, null, e.id
    from crm.reg_entry e left join crm.lead l on l.entry_id = e.id
    where (e.qflags & private.qflag_problem_mask()) <> 0 and e.in_register and l.validation is null
      and not exists (select 1 from crm.ai_assessment a where a.entry_id = e.id
                      and (a.status = 0 or (a.status = 1 and a.subject_md5 = private.ai_subject_entry(e))))
  ), ranked as (
    select c.*, case q when 'accounts' then 0 when 'records' then 1 else 2 end as qo,
           row_number() over (partition by q order by case when p_trial then random() else 0 end, pre, g) as rn from cand c
  ), picked as (
    select r.*, row_number() over (order by case when p_trial and qo < 2 and rn > ceil(p_limit / 4.0) then 1 else 0 end, qo, rn) as item from ranked r
  )
  insert into crm.ai_assessment (run_id, item, proposal_id, entry_id, subject_md5)
  select v_run, k.item, p.id, e.id, coalesce(private.ai_subject_proposal(p), private.ai_subject_entry(e))
  from picked k
  left join lateral unnest(k.ids) as pid on true
  left join crm.val_proposal p on p.id = pid
  left join crm.reg_entry e on e.id = k.entry_id
  where k.item <= p_limit;
  end if;

  select count(distinct item) into v_n from crm.ai_assessment where run_id = v_run;
  if v_n = 0 then
    delete from crm.ai_run where id = v_run;
    return jsonb_build_object('runId', null, 'items', '[]'::jsonb);
  end if;
  update crm.ai_run set items = v_n where id = v_run;
  return jsonb_build_object('runId', v_run, 'items',
    (select jsonb_agg(private.ai_item(v_run, i) order by i) from generate_series(1, v_n) i));
end $$;

drop function api.ai_started(int, text, text);
create function api.ai_started(p_run_id int, p_batch_id text, p_model text, p_effort text default null, p_rules text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_owner();
begin
  update crm.ai_run set status = 'running', batch_id = p_batch_id, model = p_model, effort = p_effort, rules = nullif(p_rules, '')
  where id = p_run_id and status = 'preparing';
  if not found then perform private.raise_err('CR409', 'conflict', 'run ' || p_run_id || ' is not being prepared'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- Approves up to p_limit answers at or above the owner's threshold, account splits first; as before, but only answers given with the
-- present settings.
create or replace function api.ai_apply(p_limit int) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '55s' as $$
declare
  v_me   smallint := private.require_owner();
  v_min  int := private.ai_threshold();
  w      record;
  v_ok   int := 0;
  v_left int := 0;
  v_msg  text;
begin
  if p_limit is null or p_limit not between 1 and 200 then perform private.raise_err('CR422', 'invalid_payload', '1 <= limit <= 200'); end if;
  if v_min is null then return jsonb_build_object('applied', 0, 'refused', 0, 'remaining', 0); end if;
  perform pg_advisory_xact_lock(hashtext('crm.ai_apply'));
  perform set_config('crm.via', 'Claude', true);
  for w in select * from private.ai_waiting() x where private.ai_run_current(x.run_id) and x.verdict <> 'unsure' and x.confidence >= v_min
           order by x.pre, x.queue, x.run_id, x.item limit p_limit loop
    begin
      perform private.ai_apply_item(w.run_id, w.item);
      v_ok := v_ok + 1;
    exception when others then
      if sqlstate not like 'CR%' then raise; end if;
      get stacked diagnostics v_msg = message_text;
      update crm.ai_assessment set apply_error = left(v_msg, 200) where run_id = w.run_id and item = w.item;
      v_left := v_left + 1;
    end;
  end loop;
  perform set_config('crm.via', '', true);
  return jsonb_build_object('applied', v_ok, 'refused', v_left, 'remaining',
    (select count(*) from private.ai_waiting() x where private.ai_run_current(x.run_id) and x.verdict <> 'unsure' and x.confidence >= v_min));
end $$;

-- levels: agreement is measured only for runs made with the present settings.
create or replace function api.ai_status() returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_me  smallint := private.require_member();
  v_cfg jsonb := private.ai_config();
begin
  return (
    with w as materialized (select * from private.ai_waiting()),
    human as materialized (
      select h.confidence, h.agreed from private.ai_human() h where private.ai_run_current(h.run_id)),
    cur as materialized (select w.confidence from w where w.verdict <> 'unsure' and private.ai_run_current(w.run_id))
    select jsonb_build_object(
      'threshold', private.ai_threshold(),
      'model', v_cfg ->> 'model', 'effort', v_cfg ->> 'effort',
      'openRuns', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'trial', r.trial, 'items', r.items, 'startedAt', r.started_at, 'batchId', r.batch_id) order by r.id), '[]')
                   from crm.ai_run r where r.status = 'running'),
      'toAssess', (select count(*) from (
          select 1 from crm.val_proposal p where p.status = 0 and p.kind <> 'partner' and p.confidence >= private.min_conf()
          group by private.ai_queue(p.kind), p.group_key, private.ai_subject_proposal(p)
          having not bool_and(exists (select 1 from crm.ai_assessment a where a.proposal_id = p.id
                              and (a.status = 0 or (a.status = 1 and a.subject_md5 = private.ai_subject_proposal(p)))))) s)
        + (select count(*) from crm.reg_entry e left join crm.lead l on l.entry_id = e.id
           where (e.qflags & private.qflag_problem_mask()) <> 0 and e.in_register and l.validation is null
             and not exists (select 1 from crm.ai_assessment a where a.entry_id = e.id
                             and (a.status = 0 or (a.status = 1 and a.subject_md5 = private.ai_subject_entry(e))))),
      'waiting', jsonb_build_object('accept', (select count(*) from w where verdict = 'accept'),
        'reject', (select count(*) from w where verdict = 'reject'), 'unsure', (select count(*) from w where verdict = 'unsure')),
      'applied', (select count(*) from (select distinct run_id, item from crm.ai_assessment where applied_at is not null and undone_at is null) s),
      'undone', (select count(*) from (select distinct run_id, item from crm.ai_assessment where undone_at is not null) s),
      'levels', (select jsonb_agg(jsonb_build_object('from', f,
          'waiting', (select count(*) from cur where confidence >= f),
          'checked', (select count(*) from human where confidence >= f),
          'agreed', (select count(*) from human where confidence >= f and agreed)) order by f desc) from unnest(array[95, 90, 85, 80, 70, 60, 50]) f),
      'trialItems', (v_cfg ->> 'trialItems')::int,
      'finished', (select coalesce(jsonb_agg(jsonb_build_object('model', g.model, 'effort', g.effort, 'items', g.items, 'inputTokens', g.i, 'outputTokens', g.o) order by g.model, g.effort), '[]')
          from (select model, effort, sum(items) as items, sum(input_tokens) as i, sum(output_tokens) as o
                from crm.ai_run where status = 'done' or input_tokens > 0 group by model, effort) g),
      'lastError', (select r.error from crm.ai_run r where r.status = 'failed'
                    and r.id = (select max(id) from crm.ai_run where status in ('done', 'failed')))));
end $$;

select private.apply_api_grants();
