-- Slimmer Walidacja queue (SPEC 4.7, 6.7; CONTRACT Deviations 76). On the real register 21 205 records waited for a person:
-- 15 625 only because the register holds no usable contact, 5 046 only because their account is in an open proposal, which has
-- its own tab. From here on:
--   * "Do sprawdzenia" is derived from the entry's own data errors only (a wrong NIP or e-mail);
--   * 'partner' proposals are relations: they leave the queue and the counters and show on the record card;
--   * entries without a contact are found with the existing filter `qflagsAny` (1040).
-- Function bodies below are the previous ones except for the lines named in the comment above each.

-- NIP_BAD_FORMAT 2 | NIP_PLACEHOLDER 4 | NIP_CHECKSUM 8 | EMAIL_INVALID 32 | EMAIL_TYPO 64 (contract.ts QFLAG_PROBLEM_MASK).
-- Not in it: NO_CONTACT and PHONE_UNPARSEABLE (nothing to correct in the register data), REG_DUPLICATE and ACCOUNT_CHECK
-- (both have a proposal in "Konta").
create or replace function private.qflag_problem_mask() returns int
language sql immutable parallel safe set search_path = '' as $$ select 110 $$;

-- validation: derived from the mask only
create or replace function private.compile_filter(p_filter jsonb, p_me smallint, p_skip text default null)
returns text language plpgsql stable set search_path = '' as $$
declare
  f      jsonb := coalesce(p_filter, '{}'::jsonb);
  parts  text[] := '{}';
  facets constant text[] := array['p.status','p.rodzaje','p.grp','p.spec','p.dz','p.fn','p.forma','p.formType','p.woj',
    'r.src','r.grupaPraktyk','r.gz','r.typ','r.rodzaj','r.rd','r.spec','r.zakres','r.forma','r.organ','r.status','r.woj'];
  v_kind text;
  k      text;
  vals   jsonb;
  fk     text;
  ids    smallint[];
  pred   text;
  m      int;
  n      int;
  v      text;
  rd     date;
  dflt   smallint := private.default_status();
  q      text;
  pat    text;
  digits text;
  cond   text[];
  arr    int[];
  has_none boolean;
  el     text;
  mask   constant int := private.qflag_problem_mask();
begin
  if jsonb_typeof(f) is distinct from 'object' then
    perform private.raise_err('CR422', 'invalid_payload', 'filter must be an object');
  end if;
  v_kind := coalesce(f ->> 'kind', 'all');
  if v_kind not in ('p', 'r', 'all') then
    perform private.raise_err('CR422', 'invalid_payload', 'filter.kind');
  end if;
  if v_kind <> 'all' then parts := parts || format('e.kind = %L', v_kind); end if;

  -- register facets: OR within a facet, AND across facets
  if jsonb_typeof(f -> 'sel') = 'object' then
    for k, vals in select key, value from jsonb_each(f -> 'sel') loop
      if not (k = any (facets)) then
        perform private.raise_err('CR422', 'invalid_payload', 'filter.sel: unknown facet ' || left(k, 40));
      end if;
      if k = p_skip or jsonb_typeof(vals) is distinct from 'array' or jsonb_array_length(vals) = 0 then continue; end if;
      fk := left(k, 1);
      if v_kind <> 'all' and fk <> v_kind then continue; end if;
      if k = 'p.fn' then
        -- tree prefixes; a value ending with '=' matches that code exactly
        select array_agg(d.id) into ids from crm.reg_dict d
        where d.facet = k and exists (
          select 1 from jsonb_array_elements_text(vals) as s(x)
          where d.val = x
             or (right(x, 1) = '=' and d.val = left(x, -1))
             or (right(x, 1) <> '=' and d.val like private.like_escape(x) || '%'));
      else
        select array_agg(d.id) into ids from crm.reg_dict d
        where d.facet = k and d.val in (select jsonb_array_elements_text(vals));
      end if;
      if ids is null then pred := 'false'; else pred := format('e.fv && %L::smallint[]', ids::text); end if;
      if v_kind = 'all' then pred := format('(e.kind <> %L or %s)', fk, pred); end if;
      parts := parts || pred;
    end loop;
  end if;

  -- contact presence
  if jsonb_typeof(f -> 'contact') = 'object' then
    m := (case when f #>> '{contact,email}' = 'true' then 1 else 0 end)
       + (case when f #>> '{contact,tel}' = 'true' then 2 else 0 end)
       + (case when f #>> '{contact,www}' = 'true' then 4 else 0 end)
       + (case when f #>> '{contact,nip}' = 'true' then 8 else 0 end)
       + (case when f #>> '{contact,mobile}' = 'true' then 16 else 0 end);
    if m > 0 then parts := parts || format('(e.cflags & %s) = %s', m, m); end if;
  end if;

  -- free text: name, NIP, e-mail, phone
  q := nullif(btrim(coalesce(f ->> 'q', '')), '');
  if q is not null then
    if length(q) > 200 then perform private.raise_err('CR422', 'invalid_payload', 'filter.q too long'); end if;
    pat := '%' || private.like_escape(private.f_unaccent(lower(q))) || '%';
    digits := regexp_replace(q, '\D', '', 'g');
    cond := array[format('private.f_unaccent(lower(e.name)) like %L', pat),
                  format('lower(e.email) like %L', '%' || private.like_escape(lower(q)) || '%'),
                  format('lower(array_to_string(e.emails, '' '')) like %L', '%' || private.like_escape(lower(q)) || '%')];
    -- NIP contains: only when the text has no letters (otherwise "Lekarz 24" would match every NIP with 24)
    if length(digits) >= 3 and q !~ '[[:alpha:]]' then
      cond := cond || format('e.nip like %L', '%' || digits || '%');
    end if;
    if length(digits) >= 9 and q !~ '[[:alpha:]]' then
      cond := cond || format('e.nums @> array[%s]::int[]', right(digits, 9)::int);
    end if;
    parts := parts || ('(' || array_to_string(cond, ' or ') || ')');
  end if;

  if nullif(btrim(coalesce(f ->> 'miasto', '')), '') is not null then
    parts := parts || format('private.f_unaccent(lower(e.miasto)) like %L',
      '%' || private.like_escape(private.f_unaccent(lower(btrim(f ->> 'miasto')))) || '%');
  end if;

  -- dates and counters
  n := coalesce((f ->> 'wpisRel')::int, 0);
  if n not in (0, 1, 6, 12) then perform private.raise_err('CR422', 'invalid_payload', 'filter.wpisRel'); end if;
  if n > 0 then
    rd := coalesce(private.latest_report_date(), private.today());
    parts := parts || format('e.wpis >= %L::date', (rd - make_interval(months => n))::date);
  else
    if f ->> 'wpisOd' is not null then parts := parts || format('e.wpis >= %L::date', (f ->> 'wpisOd')::date); end if;
    if f ->> 'wpisDo' is not null then parts := parts || format('e.wpis <= %L::date', (f ->> 'wpisDo')::date); end if;
  end if;
  if f ->> 'stanOd' is not null then parts := parts || format('e.stan >= %L::date', (f ->> 'stanOd')::date); end if;
  if f ->> 'spec1Min' is not null then
    parts := parts || format('(e.kind <> %L or e.spec1 >= %s)', 'p', (f ->> 'spec1Min')::int);
  end if;
  if f ->> 'nkMin' is not null then
    parts := parts || format('(e.kind <> %L or e.nk >= %s)', 'p', (f ->> 'nkMin')::int);
  end if;
  if jsonb_typeof(f -> 'entityType') = 'array' and jsonb_array_length(f -> 'entityType') > 0 then
    parts := parts || format('e.entity_type = any (%L::smallint[])', private.int_array(f -> 'entityType')::text);
  end if;
  if jsonb_typeof(f -> 'nipStatus') = 'array' and jsonb_array_length(f -> 'nipStatus') > 0 then
    parts := parts || format('e.nip_status = any (%L::smallint[])', private.int_array(f -> 'nipStatus')::text);
  end if;
  if f ->> 'qflagsAny' is not null and (f ->> 'qflagsAny')::int <> 0 then
    parts := parts || format('(e.qflags & %s) <> 0', (f ->> 'qflagsAny')::int);
  end if;

  v := coalesce(f ->> 'inRegister', 'yes');
  if v = 'yes' then parts := parts || 'e.in_register'::text;
  elsif v = 'no' then parts := parts || 'not e.in_register'::text;
  elsif v <> 'all' then perform private.raise_err('CR422', 'invalid_payload', 'filter.inRegister'); end if;
  if f ->> 'accountPrimaryOnly' = 'true' then parts := parts || 'e.is_account_primary'::text; end if;

  if f ->> 'newInRun' is not null then
    n := case when f ->> 'newInRun' = 'last' then private.latest_run() else (f ->> 'newInRun')::int end;
    parts := parts || case when n is null then 'false' else format('e.first_run = %s', n) end;
  end if;
  if f ->> 'changedInRun' is not null then
    n := case when f ->> 'changedInRun' = 'last' then private.latest_run() else (f ->> 'changedInRun')::int end;
    parts := parts || case when n is null then 'false'
                      else format('(e.last_change_run = %s and e.first_run is distinct from %s)', n, n) end;
  end if;

  -- CRM filters (a missing lead row means default values)
  if jsonb_typeof(f -> 'status') = 'array' and jsonb_array_length(f -> 'status') > 0 then
    parts := parts || format('coalesce(l.status_id, %s) = any (%L::smallint[])', dflt, private.int_array(f -> 'status')::text);
  end if;
  if jsonb_typeof(f -> 'owner') = 'array' and jsonb_array_length(f -> 'owner') > 0 then
    arr := '{}'; has_none := false;
    for el in select jsonb_array_elements_text(f -> 'owner') loop
      if el = 'none' then has_none := true;
      elsif el = 'me' then arr := arr || p_me::int;
      else arr := arr || el::int; end if;
    end loop;
    parts := parts || format('(l.owner_id = any (%L::smallint[])%s)', arr::text, case when has_none then ' or l.owner_id is null' else '' end);
  end if;
  if jsonb_typeof(f -> 'tags') = 'array' and jsonb_array_length(f -> 'tags') > 0 then
    parts := parts || format('l.tags %s %L::smallint[]',
      case when f ->> 'tagsMode' = 'all' then '@>' else '&&' end, private.int_array(f -> 'tags')::text);
  end if;
  if jsonb_typeof(f -> 'validation') = 'array' and jsonb_array_length(f -> 'validation') > 0 then
    parts := parts || format(
      'coalesce(l.validation, case when (e.qflags & %s) <> 0 then 1 else 0 end) = any (%L::smallint[])',
      mask, private.int_array(f -> 'validation')::text);
  end if;
  v := f ->> 'nextStep';
  if v is not null then
    parts := parts || case v
      when 'overdue' then format('l.next_step_at < %L::date', private.today())
      when 'today'   then format('l.next_step_at = %L::date', private.today())
      when 'due'     then format('l.next_step_at <= %L::date', private.today())
      when 'week'    then format('(l.next_step_at >= %L::date and l.next_step_at <= %L::date)', private.today(), private.today() + 7)
      when 'none'    then 'l.next_step_at is null'
      when 'any'     then 'l.next_step_at is not null'
      else 'false' end;
    if v not in ('overdue', 'today', 'due', 'week', 'none', 'any') then
      perform private.raise_err('CR422', 'invalid_payload', 'filter.nextStep');
    end if;
  end if;
  v := coalesce(f ->> 'dnc', 'all');
  if v = 'exclude' then parts := parts || 'not coalesce(l.dnc, false)'::text;
  elsif v = 'only' then parts := parts || 'coalesce(l.dnc, false)'::text;
  elsif v <> 'all' then perform private.raise_err('CR422', 'invalid_payload', 'filter.dnc'); end if;
  v := f ->> 'lastContact';
  if v is not null then
    parts := parts || case v
      when 'never'   then 'l.last_contact_at is null'
      when '7d'      then 'l.last_contact_at >= now() - interval ''7 days'''
      when '30d'     then 'l.last_contact_at >= now() - interval ''30 days'''
      when '90d'     then 'l.last_contact_at >= now() - interval ''90 days'''
      when 'older90' then 'l.last_contact_at < now() - interval ''90 days'''
      else null end;
    if v not in ('never', '7d', '30d', '90d', 'older90') then
      perform private.raise_err('CR422', 'invalid_payload', 'filter.lastContact');
    end if;
  end if;
  if f ->> 'listId' is not null then
    parts := parts || format('exists (select 1 from crm.list_member lm where lm.list_id = %s and lm.entry_id = e.id)', (f ->> 'listId')::int);
  end if;
  v := f ->> 'network';
  if v is not null then
    parts := parts || case
      when v = 'any'  then 'exists (select 1 from crm.network_member nm where nm.account_key = e.account_key)'
      when v = 'none' then 'not exists (select 1 from crm.network_member nm where nm.account_key = e.account_key)'
      else format('exists (select 1 from crm.network_member nm where nm.account_key = e.account_key and nm.network_id = %s)', v::int) end;
  end if;
  if f ->> 'openProposal' = 'true' then
    parts := parts || 'e.account_key in (select account_key from crm.v_open_member)'::text;
  end if;
  if jsonb_typeof(f -> 'entryIds') = 'array' then
    arr := private.int_array(f -> 'entryIds');
    if cardinality(arr) > 5000 then perform private.raise_err('CR413', 'too_many_rows', 'entryIds above 5000'); end if;
    parts := parts || format('e.id = any (%L::int[])', arr::text);
  end if;

  return case when cardinality(parts) = 0 then 'true' else array_to_string(parts, ' and ') end;
exception
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow
     or numeric_value_out_of_range or invalid_parameter_value then
    perform private.raise_err('CR422', 'invalid_payload', 'filter value has the wrong type (' || sqlerrm || ')');
    return null;
end $$;

-- validation: derived from the mask only
create or replace function private.lead_row(e crm.reg_entry, l crm.lead) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', e.id,
    'kind', e.kind::text,
    'src', private.src_name(e.src),
    'name', e.name,
    'nip', e.nip,
    'email', coalesce(
      (select c.value from crm.lead_contact c
        where c.entry_id = e.id and c.kind = 'email' and c.source = 'crm' and c.is_primary and c.status <> 'invalid' limit 1),
      case when exists (select 1 from crm.lead_contact c
                         where c.entry_id = e.id and c.kind = 'email' and c.source = 'register' and c.status = 'invalid'
                           and c.value_norm = private.normalize_email(e.email))
           then null else e.email end),
    'tel', coalesce(
      (select c.value from crm.lead_contact c
        where c.entry_id = e.id and c.kind = 'phone' and c.source = 'crm' and c.is_primary and c.status <> 'invalid' limit 1),
      case when e.tel_norm is not null and exists (select 1 from crm.lead_contact c
                         where c.entry_id = e.id and c.kind = 'phone' and c.source = 'register' and c.status = 'invalid'
                           and c.value_norm = e.tel_norm::text)
           then null else e.tel end),
    'mobile', e.mobile::text,
    'www', e.www,
    'miasto', e.miasto,
    'woj', (select d.val from crm.reg_dict d where d.id = any (e.fv) and d.facet in ('p.woj', 'r.woj') limit 1),
    'wpis', e.wpis,
    'stan', e.stan,
    'nz', e.nz,
    'nk', e.nk,
    'spec1', e.spec1,
    'entityType', e.entity_type,
    'inRegister', e.in_register,
    'qEmail', e.q_email,
    'qPhone', e.q_phone,
    'qflags', e.qflags,
    'accountKey', e.account_key,
    'accountSize', e.account_size,
    'statusId', coalesce(l.status_id, private.default_status()),
    'ownerId', l.owner_id,
    'tags', to_jsonb(coalesce(l.tags, '{}'::smallint[])),
    'validation', coalesce(l.validation,
      case when (e.qflags & private.qflag_problem_mask()) <> 0 then 1 else 0 end),
    'validationIsDerived', l.validation is null,
    'dnc', coalesce(l.dnc, false),
    'nextStepAt', l.next_step_at,
    'nextStepNote', l.next_step_note,
    'lastContactAt', l.last_contact_at,
    'networkId', (select nm.network_id from crm.network_member nm where nm.account_key = e.account_key),
    'version', coalesce(l.version, 0))
$$;

-- partners: entries linked by a 'partner' relation (a partner's own practice, or the group practice / s.c.); such proposals
-- are no longer listed under proposals
create or replace function api.lead_get(p_entry_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_member();
  e    crm.reg_entry;
  l    crm.lead;
  v_net jsonb;
begin
  select * into e from crm.reg_entry where id = p_entry_id;
  if not found then perform private.raise_err('CR404', 'not_found', 'entry ' || p_entry_id); end if;
  select * into l from crm.lead where entry_id = e.id;
  select jsonb_build_object('id', n.id, 'name', n.name,
                            'members', (select count(*) from crm.network_member x where x.network_id = n.id))
    into v_net from crm.network_member nm join crm.network n on n.id = nm.network_id where nm.account_key = e.account_key;

  return jsonb_build_object(
    'row', private.lead_row(e, l),
    'regKey', private.reg_key(e),
    'ks', e.ks,
    'org', (select d.val from crm.reg_dict d where d.id = e.reg_org),
    'kod', e.kod,
    'facets', (select coalesce(jsonb_object_agg(g.facet, g.vals), '{}'::jsonb)
               from (select d.facet, jsonb_agg(d.val order by d.val) as vals from crm.reg_dict d
                     where d.id = any (e.fv) and d.facet <> 'org' group by d.facet) g),
    'rec', (select (b.recs::jsonb) -> e.id::text from crm.reg_detail_block b where b.block_no = (e.id >> 5)),
    'lead', case when l.entry_id is null then null else jsonb_build_object(
        'shortName', l.short_name, 'dncReason', l.dnc_reason, 'dncAt', l.dnc_at,
        'validationNote', l.validation_note, 'checklist', l.checklist,
        'validatedAt', l.validated_at, 'validatedBy', l.validated_by,
        'regChangedAfterValidation', l.validated_at is not null and exists (
           select 1 from crm.reg_change c join crm.import_run r on r.id = c.run_id
           where c.entry_id = e.id and (c.fields & 1) <> 0 and r.finished_at > l.validated_at)) end,
    'contacts', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'value', c.value,
                   'personName', c.person_name, 'personRole', c.person_role, 'status', c.status,
                   'isPrimary', c.is_primary, 'source', c.source, 'note', c.note, 'updatedAt', c.updated_at) order by c.id), '[]')
                 from crm.lead_contact c where c.entry_id = e.id),
    'account', private.lead_rows((select coalesce(array_agg(s.id), '{}') from
                 (select x.id from crm.reg_entry x where x.account_key = e.account_key and x.id <> e.id order by x.id limit 50) s)),
    'network', v_net,
    'proposals', (select coalesce(jsonb_agg(private.proposal_json(p) order by p.status, p.confidence desc, p.id), '[]')
                  from crm.val_proposal p where p.kind <> 'partner' and p.members @> array[e.account_key] and p.status in (0, 1, 2)),
    'partners', private.lead_rows((select coalesce(array_agg(s.id order by s.id), '{}') from
                 (select x.id from crm.reg_entry x
                  where x.account_key <> e.account_key and x.account_key in
                    (select unnest(p.members) from crm.val_proposal p where p.kind = 'partner' and p.status in (0, 1) and p.members @> array[e.account_key])
                  order by x.id limit 50) s)),
    'lists', (select coalesce(jsonb_agg(jsonb_build_object('id', li.id, 'name', li.name) order by lower(li.name)), '[]')
              from crm.list_member lm join crm.list li on li.id = lm.list_id where lm.entry_id = e.id),
    'phoneOwners', (select coalesce(jsonb_object_agg(t.n::text, t.cnt), '{}'::jsonb)
                    from (select n, (select count(distinct x.account_key) from crm.reg_entry x where x.nums @> array[n]) as cnt
                          from unnest(coalesce(e.nums, '{}'::int[])) as n) t),
    'firstRun', (select jsonb_build_object('id', r.id, 'reportDate', r.report_date) from crm.import_run r where r.id = e.first_run),
    'lastChange', (select jsonb_build_object('runId', r.id, 'reportDate', r.report_date) from crm.import_run r where r.id = e.last_change_run));
end $$;

-- openProposals: without 'partner'
create or replace function api.today() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me      smallint := private.require_member();
  v_today   date := private.today();
  v_steps   int[];
  v_n_steps int;
begin
  select coalesce(array_agg(s.id order by s.next_step_at, s.id), '{}') into v_steps from (
    select e.id, l.next_step_at from crm.lead l join crm.reg_entry e on e.id = l.entry_id
    where l.owner_id = v_me and l.next_step_at <= v_today and e.in_register
    order by l.next_step_at, e.id limit 100) s;
  select count(*) into v_n_steps from crm.lead l join crm.reg_entry e on e.id = l.entry_id
    where l.owner_id = v_me and l.next_step_at <= v_today and e.in_register;

  return jsonb_build_object(
    'tasksOverdue', (select coalesce(jsonb_agg(private.task_json(t) order by t.due_date, t.due_time nulls last, t.id), '[]')
                     from (select * from crm.task where assignee_id = v_me and done_at is null and due_date < v_today
                           order by due_date, due_time nulls last, id limit 200) t),
    'tasksToday', (select coalesce(jsonb_agg(private.task_json(t) order by t.due_time nulls last, t.id), '[]')
                   from crm.task t where t.assignee_id = v_me and t.done_at is null and t.due_date = v_today),
    'nextSteps', private.lead_rows(v_steps),
    'registerChanges', (select coalesce(jsonb_agg(jsonb_build_object('row', private.lead_row(e, l), 'change', x.change,
                          'fields', to_jsonb(private.change_groups(x.fields))) order by e.name), '[]')
                        from (select * from private.today_changes(v_me) order by entry_id limit 100) x
                        join crm.reg_entry e on e.id = x.entry_id left join crm.lead l on l.entry_id = e.id),
    'counts', jsonb_build_object(
      'tasksOverdue', (select count(*) from crm.task where assignee_id = v_me and done_at is null and due_date < v_today),
      'tasksToday', (select count(*) from crm.task where assignee_id = v_me and done_at is null and due_date = v_today),
      'nextSteps', v_n_steps,
      'registerChanges', (select count(*) from private.today_changes(v_me)),
      'openProposals', (select count(*) from crm.val_proposal where status = 0 and kind <> 'partner' and confidence >= private.min_conf())));
end $$;

-- records from the mask only; networks and byKind without 'partner'
create or replace function api.val_summary(p_filter jsonb) returns jsonb
language plpgsql security definer set search_path = '' set statement_timeout = '50s' as $$
declare
  v_me   smallint := private.require_member();
  v_acc  text[] := private.filter_accounts(p_filter, v_me);
  v_rec  jsonb;
  v_min  int := private.min_conf();
begin
  execute format(
    'select jsonb_build_object(''doSprawdzenia'', count(*) filter (where v = 1), ''zweryfikowany'', count(*) filter (where v = 2), ''odrzucony'', count(*) filter (where v = 3), ''niezweryfikowany'', count(*) filter (where v = 0)) from (select coalesce(l.validation, case when (e.qflags & %s) <> 0 then 1 else 0 end) as v from crm.reg_entry e left join crm.lead l on l.entry_id = e.id where %s) s',
    private.qflag_problem_mask(), private.compile_filter(coalesce(case when jsonb_typeof(p_filter) = 'object' then p_filter end, '{}'::jsonb), v_me))
    into v_rec;
  return jsonb_build_object(
    'queues', jsonb_build_object(
      'accounts', (select jsonb_build_object('open', count(*) filter (where status = 0), 'decided', count(*) filter (where status in (1, 2)))
                   from crm.val_proposal where kind in ('account_check', 'person', 'reg_duplicate') and confidence >= v_min
                     and (v_acc is null or members && v_acc)),
      'networks', (select jsonb_build_object('open', count(*) filter (where status = 0), 'decided', count(*) filter (where status in (1, 2)))
                   from crm.val_proposal where kind in ('email', 'domain', 'www', 'phone') and confidence >= v_min
                     and (v_acc is null or members && v_acc)),
      'records', jsonb_build_object('open', (v_rec ->> 'doSprawdzenia')::int,
                                    'decided', (v_rec ->> 'zweryfikowany')::int + (v_rec ->> 'odrzucony')::int)),
    'byKind', (select coalesce(jsonb_object_agg(k.kind, k.n), '{}'::jsonb)
               from (select kind, count(*) as n from crm.val_proposal
                     where status = 0 and kind <> 'partner' and confidence >= v_min and (v_acc is null or members && v_acc) group by kind) k),
    'records', v_rec);
end $$;

select private.apply_api_grants();
