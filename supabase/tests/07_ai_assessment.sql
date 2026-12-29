-- Slim Walidacja queue and Claude's assessments: claim, save, apply, undo.
begin;
select no_plan();
update crm.team_member set user_id = null where email like '%@example.test';

create function public.t_login(p_email text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', md5(p_email)::uuid, 'email', p_email, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function public.t_int(p_sql text) returns int language plpgsql security definer set search_path = '' as $$
declare v int; begin execute p_sql into v; return v; end $$;
create function public.t_text(p_sql text) returns text language plpgsql security definer set search_path = '' as $$
declare v text; begin execute p_sql into v; return v; end $$;
create function public.t_do(p_sql text) returns void language plpgsql security definer set search_path = '' as $$ begin execute p_sql; end $$;
-- everything a decision may change, as one value
create function public.t_state() returns text language sql security definer set search_path = '' as $$
  select md5(concat_ws('#',
    (select string_agg(id || account_key || account_size || is_account_primary, ',' order by id) from crm.reg_entry),
    (select string_agg(account_key || network_id, ',' order by account_key) from crm.network_member),
    (select string_agg(key_hash || action || coalesce(account_key, ''), ',' order by key_hash) from crm.val_decision),
    (select string_agg(id || name, ',' order by id) from crm.network),
    (select string_agg(id || ':' || status || coalesce(network_id, 0), ',' order by id) from crm.val_proposal),
    (select string_agg(entry_id || coalesce(validation, 9)::text || coalesce(validation_note, ''), ',' order by entry_id) from crm.lead where validation is not null),
    (select string_agg(id || coalesce(value, ''), ',' order by id) from crm.lead_contact))) $$;
create function public.t_run() returns int language sql security definer set search_path = '' as $$ select max(id) from crm.ai_run $$;
create function public.t_item(p_where text) returns int language plpgsql security definer set search_path = '' as $$
declare v int; begin
  execute 'select a.item from crm.ai_assessment a left join crm.val_proposal p on p.id = a.proposal_id left join crm.reg_entry e on e.id = a.entry_id where a.run_id = (select max(id) from crm.ai_run) and ' || p_where || ' order by a.item limit 1' into v;
  return v; end $$;
create function public.t_ids() returns int[] language sql security definer set search_path = '' as $$
  select array_agg(id order by id desc) from (select min(id) as id from crm.ai_assessment where applied_at is not null and undone_at is null group by run_id, item) s $$;
create function public.t_undo_all() returns int language plpgsql as $$
declare r int; n int := 0; begin
  for r in select x from unnest(public.t_ids()) x loop perform api.ai_undo(r); n := n + 1; end loop; return n; end $$;
create function public.t_entry(p_ks text) returns jsonb language sql security definer set search_path = '' as $$ select private.ai_entry(e) from crm.reg_entry e where e.ks = p_ks $$;
-- puts three practices of two people into the account of the company P-00010
create function public.t_mixed_account() returns void language plpgsql security definer set search_path = '' as $$
declare v_key text := (select account_key from crm.reg_entry where ks = 'P-00010'); d int[]; begin
  select array_agg(id order by id) into d from (select e.id from crm.reg_entry e where e.entity_type = 4 and e.account_size = 1 and e.ks <> 'P-00010'
    and not exists (select 1 from crm.val_proposal p where e.account_key = any (p.members)) order by e.id limit 3) q;
  update crm.reg_entry set account_key = v_key, name = 'Piotr Próbny' where id = any (d[1:2]);
  update crm.reg_entry set account_key = v_key, name = 'Olga Przykładowa' where id = d[3];
  perform private.recompute_accounts(array[v_key]);
end $$;
create temp table ctx (k text primary key, v jsonb);
grant all on ctx to public;

-- slim queue ------------------------------------------------------------------------------------------------------------------
select is(private.qflag_problem_mask(), 110, 'only NIP and e-mail errors make a record "do sprawdzenia"');
insert into crm.val_proposal (kind, match_value, confidence, group_key, members)
select 'partner', 'ai-partner', 75, 'ai-partner', array[(select account_key from crm.reg_entry where ks = 'P-00001'), (select account_key from crm.reg_entry where ks = 'P-00002')];
select public.t_login('owner@example.test');
insert into ctx values ('sum', api.val_summary(null));
select is((select (v #>> '{records,doSprawdzenia}')::int from ctx where k = 'sum'),
  public.t_int('select count(*) from crm.reg_entry e left join crm.lead l on l.entry_id = e.id where coalesce(l.validation, case when e.qflags & 110 <> 0 then 1 else 0 end) = 1'),
  'the records counter counts data errors only');
select is((select v #>> '{byKind,partner}' from ctx where k = 'sum'), null, 'partner proposals are not counted');
select is(public.t_int($$select count(*) from jsonb_array_elements(api.val_queue('networks', 0::smallint, null, 0, 200)) x where x ->> 'kind' = 'partner'$$), 0, 'nor queued');
select is(jsonb_array_length(api.lead_get(public.t_int($$select id from crm.reg_entry where ks = 'P-00001'$$)) -> 'partners'),
  public.t_int($$select account_size from crm.reg_entry where ks = 'P-00002'$$), 'the record card lists the entries linked by a partner relation');
select is(public.t_int($$select count(*) from jsonb_array_elements(api.lead_get((select id from crm.reg_entry where ks = 'P-00001')) -> 'proposals') x where x ->> 'kind' = 'partner'$$), 0,
  'and not as a proposal');

-- access ----------------------------------------------------------------------------------------------------------------------
select public.t_login('anna@example.test');
select throws_ok($$select api.ai_claim(true, 10)$$, 'CR403', null, 'only the owner starts an assessment');
select throws_ok($$select api.ai_save(1, '[]', 0, 0, true, null)$$, 'CR403', null, 'only the owner stores answers');
select throws_ok($$select api.ai_apply(10)$$, 'CR403', null, 'only the owner approves in bulk');
select throws_ok($$select api.ai_threshold_set(90)$$, 'CR403', null, 'only the owner sets the threshold');
select lives_ok($$select api.ai_status()$$, 'a member sees the numbers');

-- fixtures: one e-mail error with a fixable address, one bad NIP ------------------------------------------------------------------
select public.t_do($$update crm.reg_entry set qflags = qflags & ~110 where qflags & 110 <> 0$$);
select public.t_do($$update crm.reg_entry set qflags = qflags | 64, email = 'kontakt@gmial.com' where ks = 'P-00003'$$);
select public.t_do($$update crm.reg_entry set qflags = qflags | 8 where ks = 'P-00004'$$);
select public.t_do($$update crm.lead set validation = null where validation is not null$$);

-- an entry linked only by its second e-mail and second phone
select public.t_do($$update crm.reg_entry set email = 'biuro@pierwszy.example', emails = array['biuro@pierwszy.example', 'wspolny@drugi.example'], tel = '22 555 01 01', nums = array[225550101, 225550199] where ks = 'P-00004'$$);
select is(public.t_entry('P-00004') -> 'other_emails', '["wspolny@drugi.example"]'::jsonb, 'Claude sees the further e-mails, without the main one');
select is(public.t_entry('P-00004') -> 'other_phones', '["225550199"]'::jsonb, 'and the further phone numbers');
select public.t_do($$update crm.reg_entry set emails = array[email], nums = array[225550101] where ks = 'P-00004'$$);
select ok(not public.t_entry('P-00004') ?| array['other_emails', 'other_phones'], 'an entry with one contact of each kind has no such keys');

-- three people under the NIP of one company: an approved split has to be undone exactly
select public.t_mixed_account();

select public.t_login('owner@example.test');
insert into ctx values ('toassess', to_jsonb((api.ai_status() ->> 'toAssess')::int));
insert into ctx values ('claim', api.ai_claim(false, 500));
select is(jsonb_array_length((select v -> 'items' from ctx where k = 'claim')), (select v::int from ctx where k = 'toassess'), 'a full claim takes everything there is to assess');
select is((select count(*)::int from ctx, jsonb_array_elements(v -> 'items') x where k = 'claim' and x ->> 'question' = 'record'), 2, 'both faulty records are items');
select ok((select bool_and(x ? 'accounts' and jsonb_array_length(x -> 'accounts') >= 1) from ctx, jsonb_array_elements(v -> 'items') x where k = 'claim' and x ->> 'question' <> 'record'),
  'proposal items carry the entries of their accounts');
select is((select count(*)::int from ctx, jsonb_array_elements(v -> 'items') x where k = 'claim' and x::text like '%ai-partner%'), 0, 'partner relations are not assessed');
select is((api.ai_status() ->> 'toAssess')::int, 0, 'claimed items are not offered twice');
select is(api.ai_claim(false, 500) ->> 'runId', null, 'a second claim finds nothing');

-- answers ------------------------------------------------------------------------------------------------------------------------
select lives_ok($$select api.ai_started(public.t_run(), 'msgbatch_test', 'claude-opus-5-6', 'medium')$$, 'the batch is recorded');
select is(jsonb_array_length(api.ai_status() -> 'openRuns'), 1, 'the run is open');
insert into ctx values ('check', to_jsonb(public.t_item($$p.kind = 'account_check' and p.members[1] = (select account_key from crm.reg_entry where ks = 'P-00010')$$)));
insert into ctx values ('net', to_jsonb(public.t_item($$p.kind = 'email'$$)));
insert into ctx values ('mail', to_jsonb(public.t_item($$e.ks = 'P-00003'$$)));
insert into ctx values ('nip', to_jsonb(public.t_item($$e.ks = 'P-00004'$$)));
select is((select count(*)::int from ctx where k in ('check', 'net', 'mail', 'nip') and v is not null and v <> 'null'), 4, 'the seed has an item of each kind');
select is((api.ai_save(public.t_run(), jsonb_build_array(
    jsonb_build_object('item', (select v from ctx where k = 'check'), 'verdict', 'reject', 'confidence', 96, 'reason', 'Spółka i cudza praktyka.'),
    jsonb_build_object('item', (select v from ctx where k = 'net'), 'verdict', 'accept', 'confidence', 92, 'reason', 'Ta sama marka.', 'networkName', 'Sieć Testowa Claude'),
    jsonb_build_object('item', (select v from ctx where k = 'mail'), 'verdict', 'accept', 'confidence', 97, 'reason', 'Literówka w domenie.', 'fixedEmail', 'kontakt@gmail.com'),
    jsonb_build_object('item', (select v from ctx where k = 'nip'), 'verdict', 'accept', 'confidence', 70, 'reason', 'Niepewne.'),
    jsonb_build_object('item', 999999, 'verdict', 'accept', 'confidence', 99, 'reason', 'obcy')), 1000, 500, true, null) ->> 'saved')::int, 4,
  'answers are stored; an unknown item is ignored');
select is((api.ai_save(public.t_run(), '[]', 9, 9, true, 'x') ->> 'saved')::int, 0, 'a closed run ignores a second collection');
select is((api.ai_status() #>> '{finished,0,inputTokens}')::int, 1000, 'token use is kept');
select is((api.ai_status() ->> 'toAssess')::int, (select v::int from ctx where k = 'toassess') - 4, 'items without an answer can be assessed again');
select is(public.t_int($$select count(*) from jsonb_array_elements(api.val_queue('networks', 0::smallint, null, 0, 200, 'accept')) x where x #>> '{ai,state}' = 'proposed'$$) >= 1, true, 'the queue filters on the answer');
select throws_ok($$select api.val_queue('networks', 0::smallint, null, 0, 50, 'x')$$, 'CR422', null, 'an unknown answer filter is refused');

-- apply ----------------------------------------------------------------------------------------------------------------------------
insert into ctx values ('before', to_jsonb(public.t_state()));
select is(api.ai_apply(100), '{"applied": 0, "refused": 0, "remaining": 0}'::jsonb, 'nothing is approved until the owner sets a threshold');
select is(to_jsonb(public.t_state()), (select v from ctx where k = 'before'), 'and nothing changed');
select throws_ok($$select api.ai_threshold_set(20)$$, 'CR422', null, 'a threshold below 50 is refused');
select lives_ok($$select api.ai_threshold_set(90)$$, 'the owner sets 90');
insert into ctx values ('applied', api.ai_apply(100));
select is((select (v ->> 'applied')::int from ctx where k = 'applied'), 3, 'the three answers at 90 or more are approved');
select is(public.t_int($$select l.validation from crm.lead l join crm.reg_entry e on e.id = l.entry_id where e.ks = 'P-00004'$$), null, 'the answer at 70 waits for a person');
select is(public.t_int($$select l.validation from crm.lead l join crm.reg_entry e on e.id = l.entry_id where e.ks = 'P-00003'$$), 2, 'the record is verified');
select is(public.t_text($$select c.value from crm.lead_contact c join crm.reg_entry e on e.id = c.entry_id where e.ks = 'P-00003' and c.is_primary and c.kind = 'email'$$), 'kontakt@gmail.com', 'with the corrected e-mail');
select is(public.t_int($$select count(*) from crm.network where name = 'Sieć Testowa Claude'$$), 1, 'the network has the proposed name');
select ok(public.t_int($$select count(*) from crm.val_decision where action = 'detach'$$) >= 1, 'the mixed account was split');
select is(public.t_int($$select count(distinct account_key) from crm.reg_entry where nip = (select nip from crm.reg_entry where ks = 'P-00010') or name in ('Piotr Próbny', 'Olga Przykładowa')$$), 4,
  'into the company and one account per person');
select ok(public.t_int($$select count(*) from crm.activity where body like 'Claude: %'$$) >= 3, 'the timeline says Claude decided');
select ok(public.t_text($$select note from crm.val_proposal where kind = 'account_check' and status = 2 order by decided_at desc limit 1$$) like 'Claude (pewność 96)%', 'the note signs the decision');
select ok(jsonb_array_length(api.val_queue('networks', null, null, 0, 200, 'applied')) >= 1, 'decisions made by Claude can be listed');

select is((select count(*)::int from jsonb_object_keys(api.ai_for_entries(null))), 1, 'so can the records it verified');

-- undo -----------------------------------------------------------------------------------------------------------------------------
select public.t_login('anna@example.test');
select is(public.t_undo_all(), 3, 'a member undoes all three');
select is(to_jsonb(public.t_state()), (select v from ctx where k = 'before'), 'accounts, networks, decisions, proposals, statuses and contacts are exactly as before');
select public.t_login('owner@example.test');
select is((api.ai_apply(100) ->> 'applied')::int, 0, 'an undone answer is not approved again');
select is((api.ai_status() ->> 'undone')::int, 3, 'undone answers are counted');
select throws_ok(format('select api.ai_undo(%s)', public.t_int('select min(id) from crm.ai_assessment where undone_at is not null')), 'CR409', null, 'a second undo is refused');

-- an undo after somebody else changed the data is refused -------------------------------------------------------------------------
select public.t_do($$update crm.ai_assessment set undone_at = null, applied_at = null, undo = null where undone_at is not null$$);
select is((api.ai_apply(100) ->> 'applied')::int, 3, 'approved once more');
select public.t_do($$delete from crm.network_member where network_id = (select id from crm.network where name = 'Sieć Testowa Claude')$$);
select throws_ok(format('select api.ai_undo(%s)', public.t_int($$select min(a.id) from crm.ai_assessment a join crm.val_proposal p on p.id = a.proposal_id where p.kind = 'email' and a.applied_at is not null$$)),
  'CR409', 'undo_conflict', 'undo does not overwrite a later change');

-- a refused item stays with the team ----------------------------------------------------------------------------------------------
select public.t_do($$insert into crm.val_proposal (kind, match_value, confidence, group_key, members)
  select 'person', 'npwz:lek:ai-test', 90, 'ai-test', array[(select account_key from crm.reg_entry where entity_type = 5 order by id limit 1), (select account_key from crm.reg_entry where entity_type = 4 order by id desc limit 1)]$$);
insert into ctx values ('claim2', api.ai_claim(false, 500));
select lives_ok($$select api.ai_started(public.t_run(), 'msgbatch_test2', 'claude-opus-5-6', 'medium')$$, 'second batch');
select lives_ok($$select api.ai_save(public.t_run(), jsonb_build_array(jsonb_build_object('item', public.t_item('p.match_value = ''npwz:lek:ai-test'''), 'verdict', 'accept', 'confidence', 99, 'reason', 'x')), 1, 1, true, null)$$, 'answered');
select is((api.ai_apply(100) ->> 'refused')::int, 1, 'a merge the rules forbid is refused');
select is(public.t_int($$select status from crm.val_proposal where match_value = 'npwz:lek:ai-test'$$), 0, 'the proposal stays open');
select is(public.t_text($$select apply_error from crm.ai_assessment a join crm.val_proposal p on p.id = a.proposal_id where p.match_value = 'npwz:lek:ai-test'$$), 'invalid_payload', 'with the reason kept');

-- a changed proposal needs a new answer ---------------------------------------------------------------------------------------------
select public.t_do($$update crm.val_proposal set members = members || 'n:0000000009'::text where match_value = 'npwz:lek:ai-test'$$);
select is(public.t_text($$select private.proposal_json(p) ->> 'ai' from crm.val_proposal p where match_value = 'npwz:lek:ai-test'$$), null, 'an answer about other members is not shown');

-- agreement with a person's own decisions
select public.t_do($$update crm.ai_run set finished_at = now() - interval '1 hour' where finished_at is not null$$);
select lives_ok(format($$select api.lead_update(%s, (select (api.lead_get(%s) #>> '{row,version}')::int), '{"validation":2}')$$, id, id), 'a person verifies the record Claude was unsure about')
  from (select public.t_int($$select id from crm.reg_entry where ks = 'P-00004'$$) as id) s;
select is((select (x ->> 'agreed')::int from jsonb_array_elements(api.ai_status() -> 'levels') x where x ->> 'from' = '70'), 1, 'agreement with the team is measured');

-- the owner's settings, comparison of runs ------------------------------------------------------------------------------------------
select is(api.ai_config_get() #>> '{config,model}', 'claude-opus-5-6', 'default model');
select is((select sum((x ->> 'agreed')::int)::int from jsonb_array_elements(api.ai_config_get() -> 'runs') x), 1, 'agreement is counted per run');
select ok(public.t_int($$select count(*) from crm.app_setting where key = 'val.aiThreshold'$$) = 1, 'the threshold is set');
select throws_ok($$select api.ai_config_set('{"model":"gpt","effort":"low","trialItems":50,"rules":""}')$$, 'CR422', null, 'a wrong model name is refused');
select throws_ok($$select api.ai_config_set('{"model":"claude-haiku-5-5","effort":"low","trialItems":5,"rules":""}')$$, 'CR422', null, 'a wrong trial size is refused');
select lives_ok($$select api.ai_config_set('{"model":"claude-opus-5-6","effort":"medium","trialItems":50,"rules":""}')$$, 'only the trial size changes');
select ok(public.t_int($$select count(*) from crm.app_setting where key = 'val.aiThreshold'$$) = 1, 'which keeps the threshold');
select is(api.ai_config_set('{"model":"claude-haiku-5-5","effort":"high","trialItems":50,"rules":"  Sieci aptek odrzucaj.  "}'),
  '{"model":"claude-haiku-5-5","effort":"high","trialItems":50,"rules":"Sieci aptek odrzucaj."}'::jsonb, 'model, effort and rules are stored');
select is(api.ai_status() ->> 'threshold', null, 'another model switches automatic approval off');
select is((select sum((x ->> 'checked')::int)::int from jsonb_array_elements(api.ai_status() -> 'levels') x), 0, 'and the measured agreement starts anew');
select lives_ok($$select api.ai_threshold_set(50)$$, 'even with a threshold');
select is((api.ai_apply(100) ->> 'applied')::int, 0, 'answers of the former settings are not approved');
insert into ctx values ('first', to_jsonb(public.t_int('select min(id) from crm.ai_run')));
insert into ctx values ('repeat', api.ai_claim(true, 500, (select v::int from ctx where k = 'first')));
select ok((select count(*) from ctx, jsonb_array_elements(v -> 'items') x where k = 'repeat' and x #>> '{entry,name}' = public.t_text($$select name from crm.reg_entry where ks = 'P-00004'$$)) = 1,
  'a repeated run takes the item the team has decided on');
select is((select count(*)::int from ctx, jsonb_array_elements(v -> 'items') x where k = 'repeat' and x #>> '{entry,name}' = public.t_text($$select name from crm.reg_entry where ks = 'P-00003'$$)), 0,
  'but not one Claude decided itself');
select lives_ok($$select api.ai_started(public.t_run(), 'msgbatch_rep', 'claude-haiku-5-5', 'high', 'Sieci aptek odrzucaj.')$$, 'started with the new settings');
select lives_ok($$select api.ai_save(public.t_run(), jsonb_build_array(jsonb_build_object('item', public.t_item('e.ks = ''P-00004'''), 'verdict', 'reject', 'confidence', 88, 'reason', 'x')), 10, 5, true, null)$$, 'answered');
select is((select (x ->> 'checked') || '/' || (x ->> 'agreed') from jsonb_array_elements(api.ai_status() -> 'levels') x where x ->> 'from' = '85'), '1/0', 'the new settings are compared with the decision of the team');
select is(jsonb_array_length(api.ai_status() -> 'finished'), 2, 'use is reported per model');

select * from finish();
rollback;
