-- The sales process: segment, needs, offer, contact plan, the day's work, the funnel, and what the bot sees of them.
begin;
select no_plan();
update crm.team_member set user_id = null where email like '%@example.test';
create function public.t_login(p_email text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', md5(p_email)::uuid, 'email', p_email, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform set_config('crm.bot_call', '', true); -- in production every call is its own transaction
end $$;
create function public.t_int(p_sql text) returns int language plpgsql security definer set search_path = '' as $$
declare v int; begin execute p_sql into v; return v; end $$;
create function public.t_text(p_sql text) returns text language plpgsql security definer set search_path = '' as $$
declare v text; begin execute p_sql into v; return v; end $$;
create function public.t_do(p_sql text) returns void language plpgsql security definer set search_path = '' as $$ begin execute p_sql; end $$;
create function public.t_e(p_ks text) returns int language sql security definer set search_path = '' as $$ select id from crm.reg_entry where ks = p_ks $$;
-- the plan of a lead as step/tries/problem/reason, and how many working days from today it is due
create function public.t_plan(p_ks text) returns text language sql security definer set search_path = '' as $$
  select concat_ws('/', state, step, tries, problem, reason) from crm.lead_plan where entry_id = (select id from crm.reg_entry where ks = p_ks) $$;
create function public.t_due(p_ks text) returns date language sql security definer set search_path = '' as $$
  select due_at from crm.lead_plan where entry_id = (select id from crm.reg_entry where ks = p_ks) $$;
create function public.t_wd(p_n int) returns date language sql security definer set search_path = '' as $$ select private.add_workdays(private.today(), p_n) $$;
create function public.t_act(p_ks text, p_type text, p_outcome text) returns text language sql as $$
  select api.activity_add(public.t_e(p_ks), jsonb_build_object('type', p_type, 'outcome', p_outcome)) is not null; select public.t_plan(p_ks) $$;
create temp table ctx (k text primary key, v jsonb);
grant all on ctx to public;

-- clean leads, whatever the seed did to them
delete from crm.task; delete from crm.activity; delete from crm.lead;
update crm.reg_entry set email = lower(ks) || '@lead.example' where ks in ('P-00001', 'P-00002', 'P-00003', 'P-00004', 'P-00005', 'P-00006', 'P-00007');
insert into crm.team_member (email, display_name, role) values ('bot@example.test', 'Clawbot (test)', 'bot');
insert into crm.template (kind, name, subject, body) values ('email', 'Test A', 'Temat A', 'Treść A'), ('email', 'Test P', 'Temat P', 'Treść P'), ('call', 'Test T', null, 'Rozmowa');

-- working days -------------------------------------------------------------------------------------------------------------------------
select is(private.add_workdays('2026-12-23', 1), '2026-12-28'::date, 'Christmas is skipped');
select is(private.add_workdays('2027-03-26', 1), '2027-03-30'::date, 'Easter Monday is skipped');
select is(private.is_workday('2027-05-27'), false, 'Corpus Christi');
select is(private.add_workdays('2027-01-09', 0), '2027-01-11'::date, 'a Saturday moves to Monday');

-- segments ------------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(private.lead_segment(public.t_e(k)), ' ' order by k) from unnest(array['P-00002', 'P-00005', 'P-00006', 'P-00007']) k), 'poz center center_poz other', 'worked out from the register');
select public.t_do($$update crm.reg_entry set nz = 5 where ks = 'P-00005'$$);
select is(private.lead_segment(public.t_e('P-00005')), 'network', 'more than three facilities: a network');

-- settings of the plan ---------------------------------------------------------------------------------------------------------------------
select public.t_login('owner@example.test');
select is(jsonb_array_length(api.ref_data() #> '{settings,plan,steps}'), 4, 'there is a plan from the start');
select throws_ok($$select api.plan_set('{"steps": [], "finish": {"days": 5, "returnDays": 90}}')$$, 'CR422', null, 'no steps');
select throws_ok($$select api.plan_set('{"steps": [{"kind": "email", "name": "A", "days": 0, "templates": {"any": "Nie ma"}}], "finish": {"days": 5, "returnDays": 90}}')$$, 'CR422', null, 'an unknown template');
select throws_ok($$select api.plan_set('{"steps": [{"kind": "email", "name": "A", "days": 0, "templates": {"any": "Test T"}}], "finish": {"days": 5, "returnDays": 90}}')$$, 'CR422', null, 'a template of another kind');
select throws_ok($$select api.plan_set('{"steps": [{"kind": "email", "name": "A", "days": 0}], "finish": {"days": 5, "returnDays": 90, "status": "Klient"}}')$$, 'CR422', null, 'the plan cannot end with a win');
select lives_ok($$select api.plan_set('{"steps": [{"kind": "email", "name": "Pierwsza", "days": 0, "templates": {"any": "Test A", "poz": "Test P", "center": null}},
  {"kind": "email", "name": "Przypomnienie", "days": 4}, {"kind": "call", "name": "Telefon", "days": 5, "templates": {"any": "Test T"}}], "finish": {"days": 5, "status": null, "returnDays": 90}}')$$, 'a new plan');

-- starting ----------------------------------------------------------------------------------------------------------------------------------
select public.t_login('anna@example.test');
select lives_ok(format($$select api.lead_update(%s, 0, '{"dnc": true}')$$, public.t_e('P-00003')), 'one lead does not want contact');
insert into ctx values ('s', api.plan_start(jsonb_build_object('entryIds', jsonb_build_array(public.t_e('P-00004'), public.t_e('P-00001'), public.t_e('P-00002'), public.t_e('P-00003'))), '{"perDay": 2}'));
select is((select v ->> 'started' || (v -> 'skipped')::text from ctx where k = 's'), '3{"dnc": 1}', 'three started, one skipped with the reason');
select is(array[public.t_due('P-00004'), public.t_due('P-00001'), public.t_due('P-00002')],
  array[public.t_wd(0), public.t_wd(0), public.t_text(format('select private.add_workdays(%L, 1)', public.t_wd(0)))::date], 'in the order given, two a day');
select is(public.t_text(format('select private.status_name(status_id) from crm.lead where entry_id = %s', public.t_e('P-00001'))), 'Do kontaktu', 'a new lead becomes one to contact');
select is(api.plan_start(jsonb_build_object('entryIds', jsonb_build_array(public.t_e('P-00001'))), '{}') -> 'skipped', '{"active": 1}'::jsonb, 'never twice at once');
select is(api.sales_get(public.t_e('P-00002')) #>> '{plan,template}', 'Test P', 'the template of the segment');
select is(api.sales_get(public.t_e('P-00001')) #>> '{plan,template}', 'Test A', 'else the general one');
insert into ctx values ('w', api.work_today());
select is((select v #>> '{counts,plan}' from ctx where k = 'w'), case when public.t_wd(0) = public.t_text('select private.today()')::date then '2' else '0' end, 'the first steps are in the work of the day');

-- the plan moves with the history --------------------------------------------------------------------------------------------------------------
select is(public.t_act('P-00001', 'call', 'nie_odbiera'), 'active/1/0', 'a call does not complete an e-mail step');
select is(public.t_act('P-00001', 'email', 'wyslano'), 'active/2/0', 'the first e-mail is out');
select is(public.t_due('P-00001'), public.t_wd(4), 'the reminder in four working days');
select is(public.t_act('P-00001', 'note', null), 'active/2/0', 'a note changes nothing');
select is(public.t_act('P-00001', 'email', 'wyslano'), 'active/3/0', 'the reminder is out');
select is(public.t_act('P-00001', 'call', 'nie_odbiera'), 'active/3/1', 'nobody answers');
select is(public.t_due('P-00001'), public.t_wd(1), 'again on the next working day');
select is(public.t_act('P-00001', 'call', 'zajete'), 'active/3/2', 'twice');
select is(public.t_act('P-00001', 'call', 'zly_numer'), 'active/3/2/bad_number', 'a wrong number is a problem to solve');
select is(public.t_act('P-00001', 'call', 'nie_odbiera'), 'active/4/0', 'after three tries the plan goes on');
select is(api.sales_get(public.t_e('P-00001')) #>> '{plan,kind}', 'close', 'after the last step it is time to close');
select throws_ok(format($$select api.plan_act(%s, 'skip', null)$$, public.t_e('P-00001')), 'CR409', 'plan_state', 'there is nothing to skip');
select is(api.plan_act(public.t_e('P-00001'), 'close', null) ->> 'reason', 'finished', 'closed');
select is(public.t_text(format($$select private.status_name(status_id) || '/' || (next_step_at - private.today()) from crm.lead where entry_id = %s$$, public.t_e('P-00001'))), 'Nie teraz/90', 'the lead comes back in 90 days');
select is(public.t_act('P-00002', 'call', 'rozmowa'), 'stopped/1/0/talk', 'a talk stops the plan');
select is(public.t_act('P-00004', 'email', 'wyslano'), 'active/2/0', 'another lead');
select public.t_do(format($$insert into crm.activity (entry_id, type, outcome, created_by) values (%s, 'email', 'odbity', 1)$$, public.t_e('P-00004')));
select is(public.t_plan('P-00004'), 'active/1/0/bounce', 'a bounced e-mail has to be sent again');
select is(api.plan_act(public.t_e('P-00004'), 'postpone', public.t_wd(3)) ->> 'dueAt', public.t_wd(3)::text, 'put off');
select throws_ok(format($$select api.plan_act(%s, 'postpone', '2020-01-01')$$, public.t_e('P-00004')), 'CR422', null, 'not into the past');
select is(api.plan_act(public.t_e('P-00004'), 'skip', null) ->> 'step', '2', 'skipped');
select is(api.plan_act(public.t_e('P-00004'), 'stop', null) ->> 'reason', 'manual', 'stopped by hand');
select throws_ok(format($$select api.plan_act(%s, 'stop', null)$$, public.t_e('P-00004')), 'CR409', 'plan_state', 'once');
select is(api.plan_act(public.t_e('P-00004'), 'resume', null) ->> 'step', '2', 'and taken up again');
select is(public.t_act('P-00004', 'email', 'odpowiedz'), 'stopped/2/0/reply', 'an answer stops the plan');
select is(api.plan_start(jsonb_build_object('entryIds', jsonb_build_array(public.t_e('P-00001'), public.t_e('P-00006'), public.t_e('P-00007'))), '{}') ->> 'started', '3', 'a closed plan can start again');
select is(public.t_text(format($$select private.status_name(status_id) || '/' || coalesce(next_step_at::text, '-') from crm.lead where entry_id = %s$$, public.t_e('P-00001'))), 'Do kontaktu/-', 'the paused lead is open again');
select lives_ok(format($$select api.lead_update(%s, (select version from (select (api.lead_get(%1$s) #>> '{row,version}')::int as version) v), '{"dnc": true}')$$, public.t_e('P-00006')), 'do not contact');
select is(public.t_plan('P-00006'), 'stopped/1/0/dnc', 'stops the plan');
select lives_ok(format($$select api.leads_bulk('{"entryIds": [%s]}', '{"action": "set_status", "statusId": 9}')$$, public.t_e('P-00007')), 'rejected');
select is(public.t_plan('P-00007'), 'stopped/1/0/status', 'stops it too');

-- needs and offer ----------------------------------------------------------------------------------------------------------------------------------
select lives_ok(format($$select api.sales_set(%s, '{"segment": "center", "brief": "Trzy filie", "needs": {"person": "Kierowniczka", "loss": "Po skierowaniu"}, "offerMonthly": 1000, "offerSetup": 0, "offerAt": "2027-01-20"}')$$, public.t_e('P-00002')), 'saved');
select is(api.sales_set(public.t_e('P-00002'), '{"needs": {"loss": null, "system": "Test"}}') -> 'needs', '{"person": "Kierowniczka", "system": "Test"}'::jsonb, 'fields of the needs are changed one by one');
select is(api.sales_get(public.t_e('P-00002')) #>> '{sales,segment}', 'center', 'a person knows better');
select is(api.sales_get(public.t_e('P-00002')) #>> '{sales,segmentAuto}', 'poz', 'the register still says its own');
select throws_ok(format($$select api.sales_set(%s, '{"offerMonthly": -5}')$$, public.t_e('P-00002')), 'CR422', null, 'a negative amount');
select throws_ok(format($$select api.sales_set(%s, '{"needs": {"other": "x"}}')$$, public.t_e('P-00002')), 'CR422', null, 'an unknown need');
select throws_ok(format($$select api.sales_set(%s, '{"price": 5}')$$, public.t_e('P-00002')), 'CR422', null, 'an unknown field');

-- the funnel -------------------------------------------------------------------------------------------------------------------------------------------
insert into ctx values ('f', api.funnel(null, null, 30));
select is((select v ->> 'total' from ctx where k = 'f'), '5', 'only leads somebody works on');
select is((select v #>> '{lost,unknown}' from ctx where k = 'f'), '1', 'a rejected lead without a reason');
select is((select v #>> '{ended,reply}' from ctx where k = 'f'), '1', 'plans ended by an answer');
select is((select sum((x ->> 'monthly')::int)::int from ctx, jsonb_array_elements(v -> 'statuses') x where k = 'f'), 1000, 'offers are summed');
select ok((select v ->> 'stuckCount' = '2' and jsonb_array_length(v -> 'stuck') = 2 from ctx where k = 'f'), 'open leads without a next step are shown');

-- messages: a person, then the bot ------------------------------------------------------------------------------------------------------------------------
select throws_ok(format($$select api.message_new(%s, '{"to": "p-00002@lead.example", "subject": "S", "body": "B"}')$$, public.t_e('P-00002')), 'CR422', 'no_mailbox', 'without a mailbox');
select public.t_login('owner@example.test');
select lives_ok($$select api.mailbox_set('handel@firma.example', 'x')$$, 'a mailbox');
select lives_ok($$select api.list_upsert('{"name": "Bot (test)"}')$$, 'a list');
select lives_ok(format($$select api.leads_bulk('{"entryIds": [%s, %s]}', '{"action": "add_to_list", "listId": %s}')$$, public.t_e('P-00001'), public.t_e('P-00002'), public.t_int($$select id from crm.list where name = 'Bot (test)'$$)), 'with two leads');
select lives_ok(format($$select api.bot_config_set('{"enabled": true, "listId": %s, "hoursFrom": 0, "hoursTo": 24, "workdays": false}')$$, public.t_int($$select id from crm.list where name = 'Bot (test)'$$)), 'the bot is on');
select public.t_login('anna@example.test');
insert into ctx values ('m', api.message_new(public.t_e('P-00001'), jsonb_build_object('to', 'p-00001@lead.example', 'subject', 'Temat A', 'body', 'Treść', 'templateId', public.t_int($$select id from crm.template where name = 'Test A'$$))));
select is(api.message_claim((select (v ->> 'id')::int from ctx where k = 'm'), '{"to": "p-00001@lead.example", "subject": "Temat A", "body": "Treść"}') ->> 'followUp', 'false', 'a person writes from the card');
select lives_ok(format($$select api.message_done(%s, 'g1', 't1', null)$$, (select v ->> 'id' from ctx where k = 'm')), 'sent');
select is(public.t_plan('P-00001'), 'active/2/0', 'the plan moved on');
select is(api.sales_get(public.t_e('P-00001')) #>> '{lastSent,subject}', 'Temat A', 'the card knows what it can follow up');
select is(api.funnel(null, null, 30) -> 'templates', '[{"name": "Test A", "sent": 1, "bounced": 0, "answered": 0}]'::jsonb, 'counted for the template');

select public.t_login('bot@example.test');
select is(api.bot_status() ->> 'planStepsDueForYou', '0', 'nothing is due for the bot yet');
select public.t_do(format('update crm.lead_plan set due_at = private.today() where entry_id = %s', public.t_e('P-00001')));
select is(jsonb_path_query_array(api.bot_search('{"planDue": true}', 0), '$.leads[*].contactPlan.name'), '["Przypomnienie"]'::jsonb, 'now the reminder is');
select ok(api.bot_lead(public.t_e('P-00002'))::text !~ 'offerMonthly|offerSetup|: 1000[,}]', 'the bot sees no amounts');
select is(api.bot_lead(public.t_e('P-00002')) ->> 'offerSentAt', '2027-01-20', 'only that there is an offer');
select is(api.bot_needs(public.t_e('P-00002'), '{"check": "Dzwonią"}') ->> 'person', 'Kierowniczka', 'needs are added to what is known');
select throws_ok(format($$select api.bot_needs(%s, '{"check": "x"}')$$, public.t_e('P-00004')), 'CR403', 'bot_not_on_list', 'only for its list');
select throws_ok(format($$select api.bot_message(%s, '{"kind": "email", "body": "B", "followUp": true}')$$, public.t_e('P-00002')), 'CR404', null, 'nothing to follow up');
select throws_ok(format($$select api.bot_message(%s, '{"kind": "email", "subject": "S", "body": "B", "templateName": "Nie ma"}')$$, public.t_e('P-00002')), 'CR422', null, 'an unknown template');
insert into ctx values ('b', api.bot_message(public.t_e('P-00001'), '{"kind": "email", "body": "Przypominam", "followUp": true, "templateName": "Test P"}'));
select is((select v ->> 'state' from ctx where k = 'b'), 'draft', 'a follow-up waits for a person');
select is(jsonb_array_length(api.bot_search('{"planDue": true}', 0) -> 'leads'), 0, 'and is no longer due for the bot');
select public.t_login('anna@example.test');
insert into ctx values ('c', api.message_claim((select (v ->> 'id')::int from ctx where k = 'b'), '{"to": "p-00001@lead.example", "subject": "Re: Temat A", "body": "Przypominam"}'));
select is((select concat_ws('/', v ->> 'threadId', v ->> 'replyGmailId', v ->> 'followUp', v ->> 'subject') from ctx where k = 'c'), 't1/g1/true/Re: Temat A', 'it goes into the same conversation');
select is(public.t_int($$select count(*)::int from (select m.id, m.entry_id, m.reply_to from crm.message m where m.body = 'Przypominam') x, lateral private.mail_json(jsonb_populate_record(null::crm.message,
  jsonb_build_object('id', x.id, 'reply_to', x.reply_to, 'to_addr', 'nowy@lead.example', 'subject', 'S', 'body', 'B'))) j where j ->> 'threadId' is null and j ->> 'followUp' = 'false' $$), 1, 'a corrected address starts a new one');

-- backup -----------------------------------------------------------------------------------------------------------------------------------------------------
select public.t_login('owner@example.test');
insert into ctx select t, api.backup_export(t, 0, 5000) from unnest(array['lead_sales', 'lead_plan', 'app_setting']) t;
select public.t_do($$delete from crm.lead_sales$$); select public.t_do($$delete from crm.lead_plan$$); select public.t_do($$delete from crm.app_setting where key = 'sales.plan'$$);
select is(api.backup_restore('lead_sales', (select v from ctx where k = 'lead_sales')), '{"skipped": 0, "inserted": 1, "unresolved": 0}'::jsonb, 'needs and offers come back');
select is((api.backup_restore('lead_plan', (select v from ctx where k = 'lead_plan')) ->> 'inserted')::int, 5, 'so do the plans');
select is(api.backup_export('lead_plan', 0, 5000), (select v from ctx where k = 'lead_plan'), 'unchanged');
select is(public.t_int($$select 1 where private.sales_plan() #>> '{steps,0,name}' = 'Pierwsza' $$), null, 'the plan of the team is gone');
select lives_ok($$select api.backup_restore('app_setting', (select v from ctx where k = 'app_setting'))$$, 'settings');
select is(api.ref_data() #>> '{settings,plan,steps,0,name}', 'Pierwsza', 'come back too');
select throws_ok($$select api.backup_restore('lead_plan', '[]'::jsonb || jsonb_build_object('regKey', (select v #>> '{0,regKey}' from ctx where k = 'lead_plan'), 'startedBy', 'owner@example.test', 'state', 'x', 'step', 1, 'dueAt', '2027-01-01'))$$, 'CR422', null, 'a wrong value is refused');
select * from finish();
rollback;
