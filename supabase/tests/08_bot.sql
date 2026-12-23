-- Clawbot: list, limits, drafts, sending, answers. The function's part (Gmail, MCP) is tested in app/.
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
create temp table ctx (k text primary key, v jsonb);
grant all on ctx to public;

insert into crm.team_member (email, display_name, role) values ('bot@example.test', 'Clawbot (test)', 'bot');
insert into crm.list (name) values ('Lista Clawbota (test)');
insert into crm.list_member (list_id, entry_id) select (select id from crm.list where name = 'Lista Clawbota (test)'), id from crm.reg_entry where ks in ('P-00001', 'P-00002');
create function public.t_e(p_ks text) returns int language sql security definer set search_path = '' as $$ select id from crm.reg_entry where ks = p_ks $$;
update crm.reg_entry set email = 'kontakt@przychodnia-a.example' where ks = 'P-00001';
update crm.reg_entry set email = 'kontakt@przychodnia-b.example', tel = '600 111 222', mobile = 600111222 where ks = 'P-00002';
delete from crm.lead_contact where entry_id in (public.t_e('P-00001'), public.t_e('P-00002'));
update crm.lead set dnc = false where entry_id in (public.t_e('P-00001'), public.t_e('P-00002'));

create function public.t_in(p_id text, p_tag text) returns jsonb language sql as $$
  select api.mail_in(jsonb_build_array(jsonb_build_object('gmailId', p_id, 'threadId', 'thread-1', 'rfcId', '<' || p_id || '@x>', 'from', 'kontakt@przychodnia-a.example',
    'to', 'handel@firma.example', 'subject', 'Re: Poprawiony', 'body', 'Odpowiedź ' || p_id, 'at', now(), 'tag', p_tag, 'own', false)), now(), null) $$;
create function public.t_reply(p_body text) returns jsonb language sql as $$
  select api.bot_message(public.t_e('P-00001'), jsonb_build_object('kind', 'email', 'replyTo', (select max(id) from (select public.t_int($q$select max(id) from crm.message where direction = 'in' and tag is null$q$) as id) s), 'body', p_body)) $$;
create function public.t_cfg(p jsonb) returns void language plpgsql as $$ begin perform public.t_do(format('update crm.app_setting set value = value || %L where key = ''bot.config''', p)); end $$;

-- settings ------------------------------------------------------------------------------------------------------------------------
select public.t_login('owner@example.test');
select throws_ok($$select api.bot_config_set('{"hoursFrom": 18, "hoursTo": 8}')$$, 'CR422', null, 'hours the wrong way round');
select throws_ok($$select api.bot_config_set('{"sendsPerDay": 9999}')$$, 'CR422', null, 'a limit outside its range');
select throws_ok($$select api.bot_config_set('{"admin": true}')$$, 'CR422', null, 'an unknown field');
select throws_ok($$select api.bot_config_set('{"listId": 999999}')$$, 'CR422', null, 'an unknown list');
select lives_ok($$select api.bot_config_set('{"enabled": true, "rules": "Pisz krótko."}')$$, 'switched on, without a list');
select is(api.bot_panel() #>> '{config,autonomy}', 'replies', 'by default the bot sends only answers');

-- the list ---------------------------------------------------------------------------------------------------------------------------
select public.t_login('bot@example.test');
select throws_ok($$select api.bot_search('{}', 0)$$, 'CR403', 'bot_no_list', 'no list, no leads');
select public.t_login('owner@example.test');
select lives_ok(format($$select api.bot_config_set('{"listId": %s, "hoursFrom": 0, "hoursTo": 24, "workdays": false}')$$, public.t_int($$select id from crm.list where name = 'Lista Clawbota (test)'$$)), 'the owner chooses the list');
select public.t_login('bot@example.test');
select is(api.bot_status() ->> 'rules', 'Pisz krótko.', 'the bot reads its rules');
select is(jsonb_array_length(api.bot_search('{}', 0) -> 'leads'), 2, 'it sees its list');
insert into ctx values ('all', api.bot_search('{"onList": false, "text": "Przychodnia Testowa 003"}', 0));
select is((select v #>> '{leads,0,onMyList}' from ctx where k = 'all'), 'false', 'it can find a lead outside the list');
select ok((select v::text !~ '@|email|phone' from ctx where k = 'all'), 'without contact data');
select throws_ok($$select api.bot_search('{"onList": false}', 5000)$$, 'CR422', null, 'and cannot page through the whole register');
select throws_ok(format('select api.bot_lead(%s)', public.t_e('P-00003')), 'CR403', 'bot_not_on_list', 'the card of another lead is closed');
select is(api.bot_lead(public.t_e('P-00001')) #>> '{emails,0}', 'kontakt@przychodnia-a.example', 'the card shows the contact data');

-- changes -----------------------------------------------------------------------------------------------------------------------------
select lives_ok(format($$select api.bot_lead_update(%s, '{"nextStepAt": "2027-01-10", "nextStepNote": "Zadzwonić"}')$$, public.t_e('P-00001')), 'next step');
select throws_ok(format($$select api.bot_lead_update(%s, '{"ownerId": 1}')$$, public.t_e('P-00001')), 'CR403', 'bot_field', 'no other fields');
select throws_ok(format($$select api.bot_lead_update(%s, '{"validation": 2}')$$, public.t_e('P-00001')), 'CR403', 'bot_field', 'no validation');
select throws_ok(format($$select api.bot_lead_update(%s, '{"dnc": false}')$$, public.t_e('P-00001')), 'CR403', 'bot_field', 'the do-not-contact flag cannot be cleared');
select throws_ok(format($$select api.bot_note(%s, 'x')$$, public.t_e('P-00003')), 'CR403', 'bot_not_on_list', 'no note outside the list');
select lives_ok(format($$select api.bot_note(%s, 'Notatka bota')$$, public.t_e('P-00001')), 'a note');
select is(public.t_text($$select m.display_name from crm.activity a join crm.team_member m on m.id = a.created_by where a.body = 'Notatka bota'$$), 'Clawbot (test)', 'signed by the bot');
insert into ctx values ('task', api.bot_task(jsonb_build_object('entryId', public.t_e('P-00001'), 'title', 'Oddzwonić', 'dueDate', '2027-01-11')));
select is(public.t_text($$select m.role from crm.task t join crm.team_member m on m.id = t.assignee_id where t.title = 'Oddzwonić'$$) <> 'bot', true, 'a task goes to a person');
select throws_ok(format($$select api.bot_task('{"doneId": %s}')$$, (select v ->> 'id' from ctx where k = 'task')), 'CR404', null, 'the bot cannot close the tasks of people');
select is(public.t_int('select count(*) from crm.bot_log'), 3, 'every change is logged');

-- drafts -------------------------------------------------------------------------------------------------------------------------------
select throws_ok(format($$select api.bot_message(%s, '{"kind":"email","to":"obcy@example.org","subject":"A","body":"B"}')$$, public.t_e('P-00001')), 'CR422', 'unknown_address', 'only addresses of the lead');
insert into ctx values ('d1', api.bot_message(public.t_e('P-00001'), '{"kind":"email","subject":"Pierwszy","body":"Dzień dobry"}'));
select is((select v ->> 'state' from ctx where k = 'd1'), 'draft', 'the first e-mail waits for a person');
select is((select v ? 'mail' from ctx where k = 'd1'), false, 'and the function gets nothing to send');
insert into ctx values ('d2', api.bot_message(public.t_e('P-00001'), '{"kind":"email","subject":"Pierwszy, wersja 2","body":"Dzień dobry"}'));
select is((select v -> 'id' from ctx where k = 'd2'), (select v -> 'id' from ctx where k = 'd1'), 'a new text replaces the waiting draft');
select is(api.bot_message(public.t_e('P-00002'), '{"kind":"sms","to":"+48 600-111-222","body":"SMS"}') ->> 'state', 'draft', 'an SMS is a draft');

-- a person approves -----------------------------------------------------------------------------------------------------------------------
select public.t_login('anna@example.test');
select throws_ok(format($$select api.message_claim(%s, '{"to":"a@example.org","subject":"S","body":"B"}')$$, (select v ->> 'id' from ctx where k = 'd1')), 'CR422', 'no_mailbox', 'without a mailbox nothing goes out');
select public.t_login('owner@example.test');
select lives_ok($$select api.mailbox_set('Handel@Firma.example', 'zaszyfrowany')$$, 'the owner connects the mailbox');
select is(api.bot_panel()::text !~ 'zaszyfrowany', true, 'the token is not shown');
select lives_ok($$select api.bot_config_set('{"signature": "Zespół Testowy"}')$$, 'a signature');
select public.t_login('anna@example.test');
insert into ctx values ('c1', api.message_claim((select (v ->> 'id')::int from ctx where k = 'd1'), '{"to":"kontakt@przychodnia-a.example","subject":"Poprawiony","body":"Treść Anny"}'));
select is((select v ->> 'body' from ctx where k = 'c1'), E'Treść Anny\n\nZespół Testowy', 'what the person saw is sent, with the signature');
select throws_ok(format($$select api.message_claim(%s, '{"to":"kontakt@przychodnia-a.example","subject":"S","body":"B"}')$$, (select v ->> 'id' from ctx where k = 'd1')), 'CR409', 'message_state', 'a second click does not send twice');
select throws_ok(format($$select api.message_decide(%s, 'restore', null)$$, (select v ->> 'id' from ctx where k = 'd1')), 'CR409', 'message_state', 'nor can it be put back at once');
select public.t_login('piotr@example.test');
select throws_ok(format($$select api.message_done(%s, 'g', 't', null)$$, (select v ->> 'id' from ctx where k = 'd1')), 'CR409', null, 'only the sender records the result');
select public.t_login('anna@example.test');
select lives_ok(format($$select api.message_done(%s, 'g-out-1', 'thread-1', null)$$, (select v ->> 'id' from ctx where k = 'd1')), 'sent');
select is(public.t_text(format($$select outcome || '/' || subject from crm.activity where entry_id = %s and type = 'email' order by id desc limit 1$$, public.t_e('P-00001'))), 'wyslano/Poprawiony', 'the history has it');
select ok(public.t_int(format('select count(*) from crm.lead where entry_id = %s and last_contact_at is not null', public.t_e('P-00001'))) = 1, 'and so has the last contact');
select is(api.message_decide(public.t_int($$select id from crm.message where kind = 'sms'$$), 'sent_by_hand', '{"body":"SMS wysłany"}') ->> 'status', 'sent', 'the SMS is marked as sent');

-- the lead answers ---------------------------------------------------------------------------------------------------------------------------
select public.t_login('bot@example.test');
select ok(api.mailbox_use(true) ? 'tokenEnc', 'the bot may look into the mailbox');
select is(api.mailbox_use(true), null, 'at most once a minute');
select is(api.mail_unknown('[{"id":"g-in-1","threadId":"thread-1"},{"id":"g-x","threadId":"obcy"},{"id":"g-out-1","threadId":"thread-1"}]'), '["g-in-1"]'::jsonb, 'only new messages of known conversations are read');
select is(public.t_in('g-in-1', null) ->> 'added', '1', 'stored');
select is(public.t_in('g-in-1', null) ->> 'added', '0', 'once');
insert into ctx values ('in', api.bot_inbox());
select is((select jsonb_array_length(v) || '/' || jsonb_array_length(v #> '{0,before}') from ctx where k = 'in'), '1/1', 'the bot gets it with the conversation');
insert into ctx values ('r1', public.t_reply('Odpowiadam'));
select is((select concat_ws('/', v ->> 'state', v #>> '{mail,threadId}', v #>> '{mail,inReplyTo}', v #>> '{mail,subject}', v #>> '{mail,to}') from ctx where k = 'r1'),
  'sending/thread-1/<g-in-1@x>/Re: Poprawiony/kontakt@przychodnia-a.example', 'an answer goes out at once, in the conversation');
select lives_ok(format($$select api.message_done(%s, null, null, 'gmail_400')$$, (select v ->> 'id' from ctx where k = 'r1')), 'Gmail refuses it');
select is(jsonb_array_length(api.bot_inbox()), 1, 'so the message waits again');
insert into ctx values ('r2', public.t_reply('Odpowiadam ponownie'));
select lives_ok(format($$select api.message_done(%s, 'g-out-2', 'thread-1', null)$$, (select v ->> 'id' from ctx where k = 'r2')), 'sent');
select is(public.t_reply('I jeszcze jedno') ->> 'state', 'draft', 'a second answer to the same message is a draft');
select is(jsonb_array_length(api.bot_inbox()), 0, 'nothing waits');

-- limits of automatic sending --------------------------------------------------------------------------------------------------------------------
select public.t_do($$update crm.message set status = 'rejected' where status = 'draft'$$);
select lives_ok($$select public.t_in('g-in-2', null)$$, 'another answer');
select public.t_cfg('{"repliesPerLead": 1}');
select throws_ok($$select public.t_reply('x')$$, 'CR403', 'reply_limit', 'limit per lead');
select public.t_cfg('{"repliesPerLead": 5, "sendsPerDay": 2}');
select throws_ok($$select public.t_reply('x')$$, 'CR403', 'send_limit', 'limit per day');
select public.t_cfg('{"sendsPerDay": 50, "hoursFrom": 0, "hoursTo": 0}');
select throws_ok($$select public.t_reply('x')$$, 'CR403', 'outside_hours', 'working hours');
select is(jsonb_array_length(api.bot_inbox()), 1, 'a refused answer leaves the message waiting');
select public.t_cfg('{"hoursTo": 24, "changesPerDay": 1}');
select throws_ok($$select public.t_reply('x')$$, 'CR403', 'bot_limit', 'limit of changes');
select public.t_cfg('{"changesPerDay": 500, "autonomy": "none"}');
select is(public.t_reply('Do akceptacji') ->> 'state', 'draft', 'with autonomy none an answer is a draft too');
select public.t_cfg('{"autonomy": "all"}');
select is(api.bot_message(public.t_e('P-00002'), '{"kind":"email","subject":"Pierwszy","body":"B"}') ->> 'state', 'sending', 'with autonomy all the first e-mail goes out');

-- special messages, do not contact ---------------------------------------------------------------------------------------------------------------
select lives_ok($$select public.t_in('g-in-3', 'auto_reply')$$, 'an automatic answer');
select lives_ok($$select public.t_in('g-in-4', 'bounce')$$, 'a bounce');
select is(jsonb_array_length(api.bot_inbox()), 0, 'neither waits for the bot');
select is(public.t_text(format($$select outcome from crm.activity where entry_id = %s order by id desc limit 1$$, public.t_e('P-00001'))), 'odbity', 'the bounce is in the history');
select lives_ok(format($$select api.bot_lead_update(%s, '{"dnc": true, "dncReason": "Prosi o brak kontaktu"}')$$, public.t_e('P-00001')), 'the bot may set do not contact');
select throws_ok(format($$select api.bot_message(%s, '{"kind":"sms","body":"x"}')$$, public.t_e('P-00001')), 'CR403', 'lead_dnc', 'and then writes no more');
select public.t_login('anna@example.test');
select throws_ok(format($$select api.message_claim(%s, '{"to":"kontakt@przychodnia-a.example","subject":"S","body":"B"}')$$, public.t_int($$select id from crm.message where body = 'Do akceptacji'$$)), 'CR403', 'lead_dnc', 'nor can a person send its draft');
select is(api.message_decide(public.t_int($$select id from crm.message where body = 'Do akceptacji'$$), 'reject', '{"reason":"Nie pisz więcej"}') ->> 'status', 'rejected', 'a draft can be rejected');
select public.t_login('bot@example.test');
select is(api.bot_status() #>> '{rejectedDrafts,0,reason}', 'Nie pisz więcej', 'and the bot learns why');

-- a message whose result never came
select public.t_do($$update crm.message set decided_at = now() - interval '11 minutes' where status = 'sending'$$);
select public.t_login('anna@example.test');
select is(api.message_decide(public.t_int($$select id from crm.message where status = 'sending'$$), 'restore', null) ->> 'status', 'draft', 'after ten minutes a person puts it back');

select * from finish();
rollback;
