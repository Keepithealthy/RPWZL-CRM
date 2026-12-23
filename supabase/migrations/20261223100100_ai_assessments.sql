-- Assessment of the Walidacja queue by Claude (SPEC 4.7a; CONTRACT 5a). The Vercel function app/api/claude.ts talks to the Claude
-- API; it holds no database credentials and calls these RPCs with the signed-in owner's token:
--   ai_claim -> (Message Batch is created) -> ai_started -> ... -> ai_save -> ai_apply
-- Claude only proposes. A decision is written by ai_apply, only at or above the confidence the owner has set (none at first),
-- through the same api.val_decide / api.lead_update a person uses, and ai_undo restores what it changed.

create table crm.ai_run (
  id            int generated always as identity primary key,
  status        text not null default 'preparing' check (status in ('preparing', 'running', 'done', 'failed')),
  trial         boolean not null,
  batch_id      text unique check (length(batch_id) <= 100),
  model         text check (length(model) <= 60),
  items         int not null default 0,
  input_tokens  bigint not null default 0,
  output_tokens bigint not null default 0,
  error         text check (length(error) <= 1000),
  started_by    smallint not null,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz
);

-- One row per assessed proposal or register entry. An item is what Claude answers once: one card of the queue (proposals with
-- the same members) or one entry; all rows of an item get the same answer.
create table crm.ai_assessment (
  id           int generated always as identity primary key,
  run_id       int not null references crm.ai_run (id) on delete cascade,
  item         int not null,
  proposal_id  int references crm.val_proposal (id) on delete cascade,
  entry_id     int references crm.reg_entry (id),
  subject_md5  text not null, -- what was assessed (private.ai_subject_*); another value now = the answer is out of date
  status       smallint not null default 0 check (status between 0 and 2), -- 0 waiting, 1 answered, 2 no answer
  verdict      text check (verdict in ('accept', 'reject', 'unsure')),
  confidence   smallint check (confidence between 0 and 100),
  reason       text check (length(reason) <= 500),
  network_name text check (length(network_name) <= 200),
  fixed_email  text check (length(fixed_email) <= 320),
  applied_at   timestamptz,
  apply_error  text check (length(apply_error) <= 200),
  undo         jsonb, -- on the first row of the item: what ai_undo restores
  undone_at    timestamptz,
  undone_by    smallint,
  constraint ai_assessment_subject check (num_nonnulls(proposal_id, entry_id) = 1),
  constraint ai_assessment_answer check (status <> 1 or (verdict is not null and confidence is not null))
);
create index ai_assessment_run on crm.ai_assessment (run_id, item);
create index ai_assessment_proposal on crm.ai_assessment (proposal_id) where proposal_id is not null;
create index ai_assessment_entry on crm.ai_assessment (entry_id) where entry_id is not null;
alter table crm.ai_run enable row level security;
alter table crm.ai_assessment enable row level security;

create or replace function private.ai_subject_proposal(p crm.val_proposal) returns text
language sql immutable set search_path = '' as $$ select md5(array_to_string(p.members, ',')) $$;

create or replace function private.ai_subject_entry(e crm.reg_entry) returns text
language sql immutable set search_path = '' as $$
  select md5(concat_ws('|', e.qflags & 110, coalesce(e.nip, ''), coalesce(e.email, ''), coalesce(e.name, ''))) $$;

create or replace function private.ai_queue(p_kind text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when p_kind in ('account_check', 'person', 'reg_duplicate') then 'accounts'
              when p_kind in ('email', 'domain', 'www', 'phone') then 'networks' end $$;

-- p_applied: the current decision is the one Claude's answer made
create or replace function private.ai_json(a crm.ai_assessment, p_applied boolean) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('id', a.id, 'verdict', a.verdict, 'confidence', a.confidence, 'reason', a.reason,
    'networkName', a.network_name, 'fixedEmail', a.fixed_email, 'error', a.apply_error,
    'state', case when p_applied then 'applied' when a.undone_at is not null then 'undone' else 'proposed' end) $$;

-- Claude's current answer for a proposal: the last one given for the present members, or the one its decision came from.
create or replace function private.ai_of_proposal(p crm.val_proposal) returns crm.ai_assessment
language sql stable set search_path = '' as $$
  select a from crm.ai_assessment a
  where a.proposal_id = p.id and a.status = 1
    and (a.subject_md5 = private.ai_subject_proposal(p) or (p.status in (1, 2) and a.applied_at = p.decided_at))
  order by (p.status in (1, 2) and a.applied_at is not distinct from p.decided_at) desc, a.id desc limit 1 $$;

create or replace function private.proposal_json(p crm.val_proposal) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'kind', p.kind, 'matchValue', p.match_value, 'confidence', p.confidence, 'groupKey', p.group_key,
    'status', p.status, 'members', to_jsonb(p.members), 'newMembers', to_jsonb(p.new_members),
    'decidedBy', p.decided_by, 'decidedAt', p.decided_at, 'note', p.note, 'networkId', p.network_id,
    'ai', (select private.ai_json(a, p.status in (1, 2) and a.undone_at is null and a.applied_at is not distinct from p.decided_at)
           from private.ai_of_proposal(p) a where a.id is not null))
$$;

-- Queue with a filter on Claude's answers. p_ai: null all, 'accept' | 'reject' | 'unsure' answered so, 'none' not assessed,
-- 'applied' decided by Claude. 'partner' proposals are no longer in the queue.
drop function api.val_queue(text, smallint, jsonb, int, int);
create function api.val_queue(p_queue text, p_status smallint, p_filter jsonb, p_offset int, p_limit int, p_ai text default null) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me    smallint := private.require_member();
  v_acc   text[] := private.filter_accounts(p_filter, v_me);
begin
  if p_limit is not null and p_limit > 200 then perform private.raise_err('CR413', 'too_many_rows', 'limit above 200'); end if;
  if p_queue not in ('accounts', 'networks') or p_limit is null or p_limit < 1 or p_offset is null or p_offset < 0 then
    perform private.raise_err('CR422', 'invalid_payload', 'queue accounts|networks (the records queue is leads_search with validation [1])');
  end if;
  if p_ai is not null and p_ai not in ('accept', 'reject', 'unsure', 'none', 'applied') then
    perform private.raise_err('CR422', 'invalid_payload', 'ai accept|reject|unsure|none|applied');
  end if;
  return (select coalesce(jsonb_agg(private.proposal_json(p) order by p.confidence desc, cardinality(p.members) desc, p.id), '[]')
          from (select x.* from crm.val_proposal x
                left join lateral private.ai_of_proposal(x) a on p_ai is not null
                where private.ai_queue(x.kind) = p_queue and x.confidence >= private.min_conf()
                  and (p_status is null or x.status = p_status)
                  and (v_acc is null or x.members && v_acc)
                  and case when p_ai is null then true
                           when p_ai = 'none' then a.id is null
                           when p_ai = 'applied' then x.status in (1, 2) and a.undone_at is null and a.applied_at = x.decided_at
                           else a.verdict = p_ai end
                order by x.confidence desc, cardinality(x.members) desc, x.id
                limit p_limit offset p_offset) p);
end $$;

-- What Claude sees --------------------------------------------------------------------------------------------------------------
-- One register entry; keys without a value are left out.
create or replace function private.ai_entry(e crm.reg_entry) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'name', left(e.name, 300),
    'type', case e.entity_type when 1 then 'company' when 2 then 'sole_trader_facility' when 3 then 'public_body' when 4 then 'individual_practice' else 'group_practice' end,
    'nip', e.nip, 'nip_valid', case when e.nip is not null then (e.qflags & 14) = 0 end,
    'licence', nullif(btrim(r.rec -> 'd' ->> 'npwz'), ''),
    'partners', case when jsonb_typeof(r.rec -> 'd' -> 'w') = 'array' then
      (select jsonb_agg(left(w ->> 'n', 120)) from (select w from jsonb_array_elements(r.rec -> 'd' -> 'w') w limit 10) s where w ->> 'n' is not null) end,
    'street', nullif(left(r.rec ->> 'ulica', 120), ''), 'postcode', e.kod, 'city', e.miasto,
    'email', left(e.email, 200), 'phone', left(e.tel, 100), 'www', left(e.www, 200),
    'left_register', case when not e.in_register then true end))
  from (select (select (b.recs::jsonb) -> e.id::text from crm.reg_detail_block b where b.block_no = (e.id >> 5)) as rec) r $$;

-- One item of a claimed run.
create or replace function private.ai_item(p_run int, p_item int) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_ids   int[];
  v_entry int;
  v_keys  text[];
  v_kind  text;
begin
  select array_agg(proposal_id order by proposal_id), max(entry_id) into v_ids, v_entry
  from crm.ai_assessment where run_id = p_run and item = p_item;
  if v_entry is not null then
    return (select jsonb_build_object('item', p_item, 'question', 'record',
              'problems', to_jsonb(array_remove(array[
                case when (e.qflags & 14) <> 0 then 'nip' end, case when (e.qflags & 96) <> 0 then 'email' end], null)),
              'entry', private.ai_entry(e),
              'same_account', (select jsonb_agg(private.ai_entry(x)) from (select x.* from crm.reg_entry x
                                where x.account_key = e.account_key and x.id <> e.id order by x.id limit 10) x))
            from crm.reg_entry e where e.id = v_entry);
  end if;
  select p.members, p.kind into v_keys, v_kind from crm.val_proposal p where p.id = v_ids[1];
  return jsonb_build_object('item', p_item,
    'question', case v_kind when 'account_check' then 'same_nip' when 'person' then 'same_person' when 'reg_duplicate' then 'duplicate' else 'network' end,
    'shared', (select jsonb_agg(jsonb_build_object('what', p.kind, 'value', left(p.match_value, 200)) order by p.id)
               from crm.val_proposal p where p.id = any (v_ids)),
    'accounts_total', cardinality(v_keys),
    'accounts', (select jsonb_agg(z.entries) from (
        select jsonb_agg(private.ai_entry(e) order by e.is_account_primary desc, e.id) as entries
        from (select x.*, row_number() over (partition by x.account_key order by x.is_account_primary desc, x.id) as rn
              from crm.reg_entry x where x.account_key = any (v_keys[1:25])) q
        join crm.reg_entry e on e.id = q.id
        where q.rn <= 8 group by e.account_key order by e.account_key) z));
end $$;

-- Starts a run: picks up to p_limit unassessed items and returns what Claude is to assess. A trial takes a random mix of the
-- three queues (a quarter accounts, a quarter records, the rest networks); a full run takes accounts, then records, then networks.
create or replace function api.ai_claim(p_trial boolean, p_limit int) returns jsonb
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

  insert into crm.ai_run (trial, started_by) values (p_trial, v_me) returning id into v_run;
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

  select count(distinct item) into v_n from crm.ai_assessment where run_id = v_run;
  if v_n = 0 then
    delete from crm.ai_run where id = v_run;
    return jsonb_build_object('runId', null, 'items', '[]'::jsonb);
  end if;
  update crm.ai_run set items = v_n where id = v_run;
  return jsonb_build_object('runId', v_run, 'items',
    (select jsonb_agg(private.ai_item(v_run, i) order by i) from generate_series(1, v_n) i));
end $$;

create or replace function api.ai_started(p_run_id int, p_batch_id text, p_model text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_owner();
begin
  update crm.ai_run set status = 'running', batch_id = p_batch_id, model = p_model where id = p_run_id and status = 'preparing';
  if not found then perform private.raise_err('CR409', 'conflict', 'run ' || p_run_id || ' is not being prepared'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- Stores answers ([{item, verdict, confidence, reason, networkName, fixedEmail}]). p_final closes the run: items without an
-- answer become free to be assessed again. A closed run is left as it is, so two browsers collecting at once do no harm.
create or replace function api.ai_save(p_run_id int, p_rows jsonb, p_input_tokens bigint, p_output_tokens bigint, p_final boolean, p_error text) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me smallint := private.require_owner();
  r    crm.ai_run;
begin
  select * into r from crm.ai_run where id = p_run_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'run ' || p_run_id); end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then perform private.raise_err('CR422', 'invalid_payload', 'rows must be an array'); end if;
  if jsonb_array_length(p_rows) > 1000 then perform private.raise_err('CR413', 'too_many_rows', 'more than 1000 rows'); end if;
  if r.status in ('done', 'failed') then return jsonb_build_object('saved', 0); end if;
  update crm.ai_assessment a set status = 1, verdict = x.verdict, confidence = x.confidence, reason = left(x.reason, 500),
    network_name = left(nullif(btrim(x."networkName"), ''), 200),
    fixed_email = case when private.email_valid(private.normalize_email(x."fixedEmail")) then private.normalize_email(x."fixedEmail") end
  from (select distinct on (y.item) y.* from jsonb_to_recordset(p_rows)
          as y(item int, verdict text, confidence smallint, reason text, "networkName" text, "fixedEmail" text) order by y.item) x
  where a.run_id = p_run_id and a.item = x.item and a.status = 0;
  if coalesce(p_final, false) then
    update crm.ai_assessment set status = 2 where run_id = p_run_id and status = 0;
    update crm.ai_run set status = case when p_error is null then 'done' else 'failed' end, finished_at = now(), error = left(p_error, 1000),
      input_tokens = coalesce(p_input_tokens, 0), output_tokens = coalesce(p_output_tokens, 0) where id = p_run_id;
  end if;
  return jsonb_build_object('saved', (select count(distinct item) from crm.ai_assessment where run_id = p_run_id and status = 1));
end $$;

-- Applying and undoing ------------------------------------------------------------------------------------------------------------
create or replace function private.ai_threshold() returns int
language sql stable set search_path = '' as $$
  select case when jsonb_typeof(value) = 'number' then (value #>> '{}')::int end from crm.app_setting where key = 'val.aiThreshold' $$;

create or replace function api.ai_threshold_set(p_value int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_owner();
begin
  if p_value is not null and p_value not between 50 and 100 then
    perform private.raise_err('CR422', 'invalid_payload', 'threshold must be null or 50..100');
  end if;
  insert into crm.app_setting (key, value, updated_by) values ('val.aiThreshold', coalesce(to_jsonb(p_value), 'null'::jsonb), v_me)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = v_me;
  return jsonb_build_object('ok', true);
end $$;

-- Answers that still wait for a decision: the item is open, unchanged since it was assessed, and was not tried or undone before.
create or replace function private.ai_waiting()
returns table (run_id int, item int, verdict text, confidence smallint, queue text, pre int) language sql stable set search_path = '' as $$
  select a.run_id, a.item, min(a.verdict), min(a.confidence), min(private.ai_queue(p.kind)), min(case p.kind when 'account_check' then 0 else 1 end)
  from crm.ai_assessment a join crm.val_proposal p on p.id = a.proposal_id
  where a.status = 1 and a.applied_at is null and a.undone_at is null and a.apply_error is null
    and p.status = 0 and a.subject_md5 = private.ai_subject_proposal(p)
    and not exists (select 1 from crm.ai_assessment n where n.proposal_id = a.proposal_id and n.status = 1 and n.id > a.id)
  group by a.run_id, a.item
  union all
  select a.run_id, a.item, a.verdict, a.confidence, 'records', 2
  from crm.ai_assessment a join crm.reg_entry e on e.id = a.entry_id left join crm.lead l on l.entry_id = e.id
  where a.status = 1 and a.applied_at is null and a.undone_at is null and a.apply_error is null
    and l.validation is null and a.subject_md5 = private.ai_subject_entry(e)
    and not exists (select 1 from crm.ai_assessment n where n.entry_id = a.entry_id and n.status = 1 and n.id > a.id) $$;

-- Applies one answered item and records how to undo it. Errors raised here leave the item to a person (see ai_apply).
create or replace function private.ai_apply_item(p_run int, p_item int) returns void
language plpgsql set search_path = '' as $$
declare
  a       crm.ai_assessment;
  p       crm.val_proposal;
  l       crm.lead;
  v_keys  text[];
  v_note  text;
  v_nets  int[];
  v_net   int;
  v_made  int;
  v_name  text;
  v_d     jsonb;
  v_undo  jsonb;
  v_ent   jsonb;
  v_mem   jsonb;
  v_id    int;
  v_prim  int;
begin
  -- the first row still open: a person may already have decided one of the card's reasons
  select b.* into a from crm.ai_assessment b
  where b.run_id = p_run and b.item = p_item
    and (b.entry_id is not null or exists (select 1 from crm.val_proposal x where x.id = b.proposal_id and x.status = 0))
  order by b.id limit 1 for update;
  v_note := 'Claude (pewność ' || a.confidence || '): ' || coalesce(a.reason, '');

  if a.entry_id is not null then
    select * into l from crm.lead where entry_id = a.entry_id;
    if a.verdict = 'accept' and a.fixed_email is not null then
      select id into v_prim from crm.lead_contact where entry_id = a.entry_id and kind = 'email' and is_primary;
      if v_prim is null then
        v_id := (api.contact_upsert(a.entry_id, jsonb_build_object('kind', 'email', 'value', a.fixed_email, 'isPrimary', true,
                   'note', 'poprawiony przez Claude')) ->> 'id')::int;
      end if;
    end if;
    perform api.lead_update(a.entry_id, coalesce(l.version, 0), jsonb_build_object(
      'validation', case a.verdict when 'accept' then 2 else 3 end, 'validationNote', v_note));
    v_undo := jsonb_build_object('note', l.validation_note, 'contactId', v_id);
  else
    select * into p from crm.val_proposal where id = a.proposal_id;
    v_keys := p.members;
    if p.kind = 'account_check' and a.verdict = 'reject'
       and not exists (select 1 from unnest(v_keys) k where cardinality(private.minority_entries(k)) > 0) then
      perform private.raise_err('CR422', 'nothing_to_split');
    end if;
    -- the state before the decision
    select coalesce(jsonb_object_agg(e.id, jsonb_build_object('key', e.account_key, 'link', to_jsonb(d))), '{}') into v_ent
    from crm.reg_entry e left join crm.val_decision d on d.key_hash = e.key_hash where e.account_key = any (v_keys);
    select coalesce(jsonb_object_agg(k, m.network_id), '{}') into v_mem
    from unnest(v_keys) k left join crm.network_member m on m.account_key = k;

    if private.ai_queue(p.kind) = 'networks' and a.verdict = 'accept' then
      select array_agg(distinct network_id) into v_nets from crm.network_member where account_key = any (v_keys);
      if cardinality(v_nets) > 1 then perform private.raise_err('CR422', 'several_networks'); end if;
      v_net := v_nets[1];
      if v_net is null then
        v_name := a.network_name;
        if v_name is not null and exists (select 1 from crm.network n where lower(n.name) = lower(v_name)) then
          v_name := left(v_name, 180) || ' #' || p.id;
        end if;
      end if;
    end if;
    for p in select x.* from crm.val_proposal x join crm.ai_assessment b on b.proposal_id = x.id
             where b.run_id = p_run and b.item = p_item and x.status = 0 order by x.id loop
      v_d := jsonb_build_object('decision', a.verdict, 'note', left(v_note, 2000));
      if v_net is not null then v_d := v_d || jsonb_build_object('networkId', v_net);
      elsif v_name is not null then v_d := v_d || jsonb_build_object('newNetworkName', v_name); end if;
      v_d := api.val_decide(p.id, v_d);
      if v_net is null and v_d ->> 'networkId' is not null then
        v_net := (v_d ->> 'networkId')::int; v_made := v_net;
      end if;
    end loop;

    v_undo := jsonb_build_object('madeNetwork', v_made,
      'members', (select coalesce(jsonb_agg(jsonb_build_object('key', b.key, 'before', b.value, 'after', m.network_id)), '[]')
                  from jsonb_each(v_mem) b left join crm.network_member m on m.account_key = b.key
                  where m.network_id is distinct from (b.value #>> '{}')::int),
      'entries', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'before', b.value -> 'key', 'link', b.value -> 'link', 'after', e.account_key)), '[]')
                  from jsonb_each(v_ent) b join crm.reg_entry e on e.id = b.key::int where e.account_key <> b.value ->> 'key'));
  end if;
  update crm.ai_assessment set applied_at = now(), undo = case when id = a.id then v_undo end
  where run_id = p_run and item = p_item
    and (entry_id is not null or exists (select 1 from crm.val_proposal x where x.id = proposal_id and x.decided_at = now()));
end $$;

-- Approves up to p_limit answers at or above the owner's threshold, account splits first. An item the rules refuse, for example
-- a person whose account has to be split first, keeps its error and stays with the team.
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
  for w in select * from private.ai_waiting() x where x.verdict <> 'unsure' and x.confidence >= v_min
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
    (select count(*) from private.ai_waiting() x where x.verdict <> 'unsure' and x.confidence >= v_min));
end $$;

-- Takes back a decision Claude made: account links, network membership, the validation status and the corrected e-mail return to
-- what they were. Refused (CR409 undo_conflict) when somebody has changed the same data since.
create or replace function api.ai_undo(p_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me   smallint := private.require_member();
  a      crm.ai_assessment;
  x      jsonb;
  v_hash bigint;
  v_keys text[] := '{}';
  v_made int;
begin
  select b.* into a from crm.ai_assessment b join crm.ai_assessment q on q.run_id = b.run_id and q.item = b.item
  where q.id = p_id and q.applied_at is not null and b.undo is not null limit 1 for update of b;
  if not found then perform private.raise_err('CR404', 'not_found', 'assessment ' || p_id); end if;
  if a.undone_at is not null then perform private.raise_err('CR409', 'undo_conflict', 'not applied'); end if;

  if a.entry_id is not null then
    if not exists (select 1 from crm.lead where entry_id = a.entry_id and validated_at = a.applied_at) then
      perform private.raise_err('CR409', 'undo_conflict', 'the validation status has changed');
    end if;
    update crm.lead set validation = null, validated_at = null, validated_by = null, validation_note = a.undo ->> 'note',
      version = version + 1, updated_at = now(), updated_by = v_me where entry_id = a.entry_id;
    delete from crm.lead_contact where id = (a.undo ->> 'contactId')::int and entry_id = a.entry_id and value_norm = a.fixed_email;
    perform private.write_activity(a.entry_id, 'validation', v_me, 'Cofnięto decyzję Claude');
  else
    if exists (select 1 from crm.ai_assessment b join crm.val_proposal p on p.id = b.proposal_id
               where b.run_id = a.run_id and b.item = a.item and b.applied_at is not null and p.decided_at is distinct from a.applied_at) then
      perform private.raise_err('CR409', 'undo_conflict', 'the proposal was decided again');
    end if;
    for x in select jsonb_array_elements(a.undo -> 'entries') loop
      update crm.reg_entry set account_key = x ->> 'before' where id = (x ->> 'id')::int and account_key = x ->> 'after' returning key_hash into v_hash;
      if not found then perform private.raise_err('CR409', 'undo_conflict', 'the account link has changed'); end if;
      delete from crm.val_decision where key_hash = v_hash;
      if jsonb_typeof(x -> 'link') = 'object' then
        insert into crm.val_decision (action, key_hash, account_key, note, decided_by, decided_at)
        values (x #>> '{link,action}', v_hash, x #>> '{link,account_key}', x #>> '{link,note}', (x #>> '{link,decided_by}')::smallint, (x #>> '{link,decided_at}')::timestamptz);
      end if;
      v_keys := v_keys || array[x ->> 'before', x ->> 'after'];
      perform private.write_activity((x ->> 'id')::int, 'validation', v_me, 'Cofnięto decyzję Claude: wpis wrócił do konta ' || (x ->> 'before'));
    end loop;
    if cardinality(v_keys) > 0 then perform private.recompute_accounts(v_keys); end if;
    for x in select jsonb_array_elements(a.undo -> 'members') loop
      delete from crm.network_member where account_key = x ->> 'key' and network_id = (x ->> 'after')::int;
      if not found then perform private.raise_err('CR409', 'undo_conflict', 'the network has changed'); end if;
      if x ->> 'before' is not null then
        insert into crm.network_member (account_key, network_id, added_by) values (x ->> 'key', (x ->> 'before')::int, v_me);
      end if;
    end loop;
    v_made := (a.undo ->> 'madeNetwork')::int;
    update crm.val_proposal set status = 0, new_members = '{}', decided_members = null, decided_by = null, decided_at = null, note = null, network_id = null
    where id in (select proposal_id from crm.ai_assessment where run_id = a.run_id and item = a.item and applied_at is not null);
    delete from crm.network n where n.id = v_made and not exists (select 1 from crm.network_member m where m.network_id = n.id);
  end if;
  update crm.ai_assessment set undone_at = now(), undone_by = v_me where run_id = a.run_id and item = a.item and applied_at is not null;
  return jsonb_build_object('ok', true);
end $$;

-- Activities written while ai_apply runs say who decided.
create or replace function private.write_activity(
  p_entry int, p_type text, p_by smallint, p_body text default null, p_outcome text default null,
  p_status_from smallint default null, p_status_to smallint default null, p_task_id bigint default null,
  p_subject text default null
) returns bigint language sql set search_path = '' as $$
  insert into crm.activity (entry_id, type, outcome, subject, body, status_from, status_to, task_id, occurred_at, created_by)
  values (p_entry, p_type, p_outcome, p_subject,
          case when current_setting('crm.via', true) = 'Claude' then concat_ws(' ', 'Claude:', p_body) else p_body end,
          p_status_from, p_status_to, p_task_id, now(), p_by)
  returning id
$$;

-- Reading -------------------------------------------------------------------------------------------------------------------------
-- Claude's answers for the given entries; null = the entries whose present validation status Claude set (at most 1000).
create or replace function api.ai_for_entries(p_ids int[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_member();
begin
  if cardinality(p_ids) > 200 then perform private.raise_err('CR413', 'too_many_rows', 'ids above 200'); end if;
  if p_ids is null then
    return (select coalesce(jsonb_object_agg(s.entry_id, private.ai_json(s.a, true)), '{}') from (
      select a.entry_id, a from crm.ai_assessment a join crm.lead l on l.entry_id = a.entry_id
      where a.applied_at is not null and a.undone_at is null and l.validated_at = a.applied_at order by a.id desc limit 1000) s);
  end if;
  return (select coalesce(jsonb_object_agg(s.entry_id, s.j), '{}') from (
    select distinct on (a.entry_id) a.entry_id,
           private.ai_json(a, a.undone_at is null and a.applied_at is not null and l.validated_at is not distinct from a.applied_at) as j
    from crm.ai_assessment a join crm.reg_entry e on e.id = a.entry_id left join crm.lead l on l.entry_id = e.id
    where a.entry_id = any (p_ids) and a.status = 1 and a.subject_md5 = private.ai_subject_entry(e)
    order by a.entry_id, a.id desc) s);
end $$;

-- Numbers for the "Claude" panel. levels: for each confidence floor, how many answers wait for approval, and how often a person's
-- own decision on an assessed item agreed with Claude's.
create or replace function api.ai_status() returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare v_me smallint := private.require_member();
begin
  return (
    with w as materialized (select * from private.ai_waiting()),
    human as materialized (
      select a.run_id, a.item, min(a.confidence) as confidence, bool_and(p.status = case a.verdict when 'accept' then 1 else 2 end) as agreed
      from crm.ai_assessment a join crm.val_proposal p on p.id = a.proposal_id
      where a.status = 1 and a.verdict <> 'unsure' and p.status in (1, 2) and a.applied_at is distinct from p.decided_at
        and p.decided_at > (select r.finished_at from crm.ai_run r where r.id = a.run_id)
      group by a.run_id, a.item
      union all
      select a.run_id, a.item, a.confidence, l.validation = case a.verdict when 'accept' then 2 else 3 end
      from crm.ai_assessment a join crm.lead l on l.entry_id = a.entry_id
      where a.status = 1 and a.verdict <> 'unsure' and l.validation in (2, 3) and a.applied_at is distinct from l.validated_at
        and l.validated_at > (select r.finished_at from crm.ai_run r where r.id = a.run_id))
    select jsonb_build_object(
      'threshold', private.ai_threshold(),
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
          'waiting', (select count(*) from w where verdict <> 'unsure' and confidence >= f),
          'checked', (select count(*) from human where confidence >= f),
          'agreed', (select count(*) from human where confidence >= f and agreed)) order by f desc) from unnest(array[95, 90, 85, 80, 70, 60, 50]) f),
      'finished', (select jsonb_build_object('items', coalesce(sum(items), 0), 'inputTokens', coalesce(sum(input_tokens), 0),
          'outputTokens', coalesce(sum(output_tokens), 0)) from crm.ai_run where status = 'done'),
      'lastError', (select r.error from crm.ai_run r where r.status = 'failed'
                    and r.id = (select max(id) from crm.ai_run where status in ('done', 'failed')))));
end $$;

select private.apply_api_grants();
