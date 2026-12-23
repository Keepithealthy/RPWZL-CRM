-- Clawbot (SPEC 4.13a; CONTRACT 5b): a sales assistant that is an outside program (OpenClaw). It signs in with its own account of
-- role 'bot' through app/api/mcp.ts and can call only the bot_* RPCs below; every other RPC refuses it. The owner's settings decide
-- which leads it works on, how much it may do in a day and whether it may send anything by itself.
-- E-mail goes out through one Google mailbox (app/api/mail.ts and app/api/mcp.ts); the database keeps the messages and decides
-- who may send what. An SMS is only drafted here: a person sends it from their phone.

alter table crm.team_member drop constraint team_member_role_check;
alter table crm.team_member add constraint team_member_role_check check (role in ('owner', 'member', 'bot'));

create table crm.message (
  id          int generated always as identity primary key,
  entry_id    int not null references crm.reg_entry (id),
  kind        text not null check (kind in ('email', 'sms')),
  direction   text not null check (direction in ('out', 'in')),
  -- out: draft -> sending -> sent | failed; draft -> rejected.  in: new -> handled
  status      text not null check (status in ('draft', 'sending', 'sent', 'failed', 'rejected', 'new', 'handled')),
  from_addr   text check (length(from_addr) <= 320),
  to_addr     text check (length(to_addr) <= 320),
  subject     text check (length(subject) <= 500),
  body        text not null check (length(body) <= 5000),
  note        text check (length(note) <= 1000),  -- what the bot tells the person who approves
  tag         text check (tag in ('auto_reply', 'bounce')),
  auto        boolean not null default false,     -- sent by the bot without a person's approval
  reply_to    int references crm.message (id),
  gmail_id    text unique check (length(gmail_id) <= 100),
  thread_id   text check (length(thread_id) <= 100),
  rfc_id      text check (length(rfc_id) <= 1000), -- Message-ID header of a received e-mail
  created_by  smallint references crm.team_member (id),
  created_at  timestamptz not null default now(),
  decided_by  smallint references crm.team_member (id),
  decided_at  timestamptz,
  sent_at     timestamptz,
  error       text check (length(error) <= 1000),
  constraint message_direction check ((direction = 'in') = (status in ('new', 'handled')))
);
create index message_entry on crm.message (entry_id, id desc);
create index message_open on crm.message (status, id) where status in ('draft', 'sending', 'failed', 'new');
create index message_thread on crm.message (thread_id, id desc) where thread_id is not null;
create index message_sent on crm.message (decided_at) where direction = 'out' and status in ('sending', 'sent');

-- What the bot changed: the audit log and the daily limit. Rows older than 180 days are removed.
create table crm.bot_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  member_id smallint not null references crm.team_member (id),
  action    text not null check (length(action) <= 40),
  entry_id  int references crm.reg_entry (id),
  detail    text check (length(detail) <= 500)
);
create index bot_log_at on crm.bot_log (at);

-- The connected mailbox. token_enc is encrypted by the Vercel function with a key the database does not have.
create table crm.mailbox (
  id           smallint primary key default 1 check (id = 1),
  address      text not null check (length(address) <= 320),
  token_enc    text not null check (length(token_enc) <= 4000),
  connected_by smallint not null references crm.team_member (id),
  connected_at timestamptz not null default now(),
  sync_at      timestamptz, -- start of the last look into the mailbox
  synced_to    timestamptz, -- everything received before this moment has been read
  error        text check (length(error) <= 200)
);
alter table crm.message enable row level security;
alter table crm.bot_log enable row level security;
alter table crm.mailbox enable row level security;

-- Who is calling ------------------------------------------------------------------------------------------------------------------
-- As before, but an account of role 'bot' passes only inside a bot_* RPC (require_bot) or the shared mail RPCs (require_any), which
-- set crm.bot_call for their own transaction. PostgREST offers no way to set it from outside.
create or replace function private.require_member() returns smallint
language plpgsql security definer set search_path = '' as $$
declare
  v_uid   uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_id    smallint;
begin
  if v_uid is null then
    perform private.raise_err('CR401', 'not_signed_in', 'no valid session');
  end if;
  select id into v_id from crm.team_member where user_id = v_uid and active;
  if v_id is null and v_email <> '' then
    -- first sign-in, or the auth user was re-created in the dashboard (old user_id no longer exists)
    update crm.team_member m set user_id = v_uid, updated_at = now()
    where m.email = v_email and m.active
      and (m.user_id is null or not exists (select 1 from auth.users u where u.id = m.user_id))
    returning m.id into v_id;
  end if;
  if v_id is null then
    perform private.raise_err('CR402', 'not_a_member', 'signed-in account is not on the active allowlist');
  end if;
  if coalesce(current_setting('crm.bot_call', true), '') <> 'on'
     and exists (select 1 from crm.team_member where id = v_id and role = 'bot') then
    perform private.raise_err('CR403', 'bot_account', 'a bot account may call the bot RPCs only');
  end if;
  update crm.team_member set last_seen_at = now()
  where id = v_id and (last_seen_at is null or last_seen_at < now() - interval '10 minutes');
  return v_id;
end $$;

create or replace function private.bot_config() returns jsonb
language sql stable set search_path = '' as $$
  select '{"enabled": false, "listId": null, "autonomy": "replies", "changesPerDay": 200, "sendsPerDay": 30, "repliesPerLead": 3,
           "hoursFrom": 8, "hoursTo": 18, "workdays": true, "fromName": "", "signature": "", "rules": ""}'::jsonb
      || coalesce((select value from crm.app_setting where key = 'bot.config'), '{}'::jsonb) $$;

create or replace function private.require_bot() returns smallint
language plpgsql security definer set search_path = '' as $$
declare v_id smallint;
begin
  perform set_config('crm.bot_call', 'on', true);
  v_id := private.require_member();
  if not exists (select 1 from crm.team_member where id = v_id and role = 'bot') then
    perform private.raise_err('CR403', 'bot_only', 'this operation is for the bot account');
  end if;
  if not (private.bot_config() ->> 'enabled')::boolean then
    perform private.raise_err('CR403', 'bot_off', 'the owner has switched the bot off');
  end if;
  return v_id;
end $$;

create or replace function private.require_any() returns smallint
language plpgsql security definer set search_path = '' as $$
declare v_id smallint;
begin
  perform set_config('crm.bot_call', 'on', true);
  v_id := private.require_member();
  if exists (select 1 from crm.team_member where id = v_id and role = 'bot') then return private.require_bot(); end if;
  perform set_config('crm.bot_call', '', true);
  return v_id;
end $$;

-- role 'bot' may be chosen; otherwise unchanged
create or replace function api.member_upsert(p_member jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_owner();
  m       crm.team_member;
  v_email text := lower(btrim(coalesce(p_member ->> 'email', '')));
  v_role  text := p_member ->> 'role';
  v_name  text := private.patch_text(p_member, 'displayName', 200);
  v_active boolean;
begin
  if jsonb_typeof(p_member) is distinct from 'object' or not private.email_valid(v_email) or coalesce(v_role, '') not in ('owner', 'member', 'bot') or v_name is null then
    perform private.raise_err('CR422', 'invalid_payload', 'email, role (owner|member|bot) and displayName are required');
  end if;
  if p_member ->> 'id' is not null then
    select * into m from crm.team_member where id = (p_member ->> 'id')::smallint for update;
    if not found then perform private.raise_err('CR404', 'not_found', 'member ' || (p_member ->> 'id')); end if;
  end if;
  v_active := coalesce((p_member ->> 'active')::boolean, m.active, true);
  -- the last active owner cannot be demoted or deactivated
  if m.id is not null and m.role = 'owner' and m.active and (v_role <> 'owner' or not v_active)
     and not exists (select 1 from crm.team_member x where x.id <> m.id and x.role = 'owner' and x.active) then
    perform private.raise_err('CR424', 'last_owner', 'at least one active owner must remain');
  end if;
  begin
    if m.id is null then
      insert into crm.team_member (email, display_name, role, phone, active) values
        (v_email, v_name, v_role, private.patch_text(p_member, 'phone', 50), v_active) returning * into m;
    else
      update crm.team_member set email = v_email, display_name = v_name, role = v_role, active = v_active,
        phone = case when p_member ? 'phone' then private.patch_text(p_member, 'phone', 50) else phone end,
        -- a changed e-mail must be linked to its auth user again on the next sign-in
        user_id = case when email <> v_email then null else user_id end, updated_at = now()
      where id = m.id returning * into m;
    end if;
  exception when unique_violation then
    perform private.raise_err('CR409', 'duplicate_email', 'this e-mail is already on the allowlist');
  end;
  return private.team_member_json(m);
end $$;

-- Settings ------------------------------------------------------------------------------------------------------------------------
create or replace function api.bot_config_set(p_config jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me  smallint := private.require_owner();
  c     jsonb;
  k     text;
  v_lim constant jsonb := '{"changesPerDay": [1, 2000], "sendsPerDay": [0, 500], "repliesPerLead": [0, 20], "hoursFrom": [0, 23], "hoursTo": [1, 24]}';
begin
  if jsonb_typeof(p_config) is distinct from 'object' then perform private.raise_err('CR422', 'invalid_payload', 'config must be an object'); end if;
  for k in select jsonb_object_keys(p_config) loop
    if not private.bot_config() ? k then perform private.raise_err('CR422', 'invalid_payload', 'unknown field ' || left(k, 40)); end if;
  end loop;
  c := private.bot_config() || p_config;
  if jsonb_typeof(c -> 'enabled') <> 'boolean' or jsonb_typeof(c -> 'workdays') <> 'boolean' or coalesce(c ->> 'autonomy', '') not in ('none', 'replies', 'all') then
    perform private.raise_err('CR422', 'invalid_payload', 'enabled, workdays, autonomy none|replies|all');
  end if;
  for k in select jsonb_object_keys(v_lim) loop
    if jsonb_typeof(c -> k) <> 'number' or c ->> k !~ '^\d{1,4}$' or (c ->> k)::int not between (v_lim -> k ->> 0)::int and (v_lim -> k ->> 1)::int then
      perform private.raise_err('CR422', 'invalid_payload', k || ' must be an integer ' || (v_lim -> k ->> 0) || '..' || (v_lim -> k ->> 1));
    end if;
  end loop;
  if (c ->> 'hoursFrom')::int >= (c ->> 'hoursTo')::int then perform private.raise_err('CR422', 'invalid_payload', 'hoursFrom must be before hoursTo'); end if;
  if c ->> 'listId' is not null and not exists (select 1 from crm.list where id::text = c ->> 'listId') then
    perform private.raise_err('CR422', 'invalid_payload', 'listId: unknown list');
  end if;
  c := c || jsonb_build_object('rules', coalesce(private.patch_text(c, 'rules', 8000), ''), 'signature', coalesce(private.patch_text(c, 'signature', 1000), ''),
    'fromName', coalesce(regexp_replace(private.patch_text(c, 'fromName', 100), '[[:cntrl:]"<>]', '', 'g'), ''));
  insert into crm.app_setting (key, value, updated_by) values ('bot.config', c, v_me)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = v_me;
  return c;
end $$;

-- the chosen list, null when none is chosen or it has been deleted
create or replace function private.bot_list() returns int
language sql stable set search_path = '' as $$ select l.id from crm.list l where l.id::text = private.bot_config() ->> 'listId' $$;

create or replace function private.bot_check_lead(p_entry int) returns void
language plpgsql stable set search_path = '' as $$
begin
  if private.bot_list() is null then perform private.raise_err('CR403', 'bot_no_list', 'the owner has not chosen a list for the bot'); end if;
  if not exists (select 1 from crm.list_member where list_id = private.bot_list() and entry_id = p_entry) then
    perform private.raise_err('CR403', 'bot_not_on_list', 'lead ' || p_entry || ' is not on the list of the bot');
  end if;
end $$;

create or replace function private.day_start() returns timestamptz
language sql stable set search_path = '' as $$ select private.today()::timestamp at time zone 'Europe/Warsaw' $$;

create or replace function private.bot_changes_today() returns int
language sql stable set search_path = '' as $$ select count(*)::int from crm.bot_log where at >= private.day_start() $$;

create or replace function private.sends_today() returns int
language sql stable set search_path = '' as $$
  select count(*)::int from crm.message where direction = 'out' and kind = 'email' and status in ('sending', 'sent') and decided_at >= private.day_start() $$;

-- Every change the bot makes passes here first.
create or replace function private.bot_change(p_me smallint, p_action text, p_entry int, p_detail text) returns void
language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('crm.bot_change'));
  if private.bot_changes_today() >= (private.bot_config() ->> 'changesPerDay')::int then
    perform private.raise_err('CR403', 'bot_limit', 'the daily limit of changes is used up; it starts again at midnight');
  end if;
  insert into crm.bot_log (member_id, action, entry_id, detail) values (p_me, p_action, p_entry, left(p_detail, 500));
end $$;

-- Contact data ----------------------------------------------------------------------------------------------------------------------
-- Usable addresses of a lead, the preferred one first: the team's primary, the register's, the others. None marked as wrong.
create or replace function private.lead_emails(p_entry int) returns text[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(s.v order by s.ord), '{}') from (
    select c.v, min(c.ord) as ord from (
      select private.normalize_email(x.value) as v, case when x.is_primary then 0 else 2 end as ord from crm.lead_contact x
        where x.entry_id = p_entry and x.kind = 'email' and x.source = 'crm' and x.status <> 'invalid'
      union all select private.normalize_email(e.email), 1 from crm.reg_entry e where e.id = p_entry
      union all select private.normalize_email(j.v), 3 from crm.reg_detail_block b, jsonb_array_elements_text(case when jsonb_typeof(b.recs::jsonb -> p_entry::text -> 'emails') = 'array'
                       then b.recs::jsonb -> p_entry::text -> 'emails' else '[]' end) j(v) where b.block_no = (p_entry >> 5)) c
    where private.email_valid(c.v) and not exists (select 1 from crm.lead_contact i where i.entry_id = p_entry and i.kind = 'email' and i.status = 'invalid'
                                                   and private.normalize_email(i.value) = c.v)
    group by c.v) s $$;

create or replace function private.nine_digits(p_phone text) returns text
language sql immutable set search_path = '' as $$ select nullif(right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 9), '') $$;

create or replace function private.lead_phones(p_entry int) returns text[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(s.v order by s.ord), '{}') from (
    select min(btrim(c.v)) as v, min(c.ord) as ord from (
      select x.value as v, case when x.is_primary then 0 else 2 end as ord from crm.lead_contact x
        where x.entry_id = p_entry and x.kind = 'phone' and x.source = 'crm' and x.status <> 'invalid'
      union all select e.mobile::text, 1 from crm.reg_entry e where e.id = p_entry
      union all select t.v, 3 from crm.reg_entry e, regexp_split_to_table(e.tel, '[,;|/]') t(v) where e.id = p_entry
      union all select j.v, 4 from crm.reg_detail_block b, jsonb_array_elements_text(case when jsonb_typeof(b.recs::jsonb -> p_entry::text -> 'phones') = 'array'
                       then b.recs::jsonb -> p_entry::text -> 'phones' else '[]' end) j(v) where b.block_no = (p_entry >> 5)) c
    where length(private.nine_digits(c.v)) = 9 and not exists (select 1 from crm.lead_contact i where i.entry_id = p_entry and i.kind = 'phone' and i.status = 'invalid'
                                                               and private.nine_digits(i.value) = private.nine_digits(c.v))
    group by private.nine_digits(c.v)) s $$;

create or replace function private.message_json(m crm.message) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', m.id, 'entryId', m.entry_id, 'entryName', e.name, 'miasto', e.miasto, 'kind', m.kind, 'direction', m.direction,
    'status', m.status, 'from', m.from_addr, 'to', m.to_addr, 'subject', m.subject, 'body', m.body, 'note', m.note, 'tag', m.tag, 'auto', m.auto,
    'replyTo', m.reply_to, 'threadId', m.thread_id, 'createdBy', m.created_by, 'createdAt', m.created_at, 'decidedBy', m.decided_by,
    'decidedAt', m.decided_at, 'sentAt', m.sent_at, 'error', m.error,
    'answers', case when m.direction = 'out' then (select r.body from crm.message r where r.id = m.reply_to) end)
  from crm.reg_entry e where e.id = m.entry_id $$;

-- Sending ---------------------------------------------------------------------------------------------------------------------------
-- Sending is at most once: a message is first marked 'sending' here, then the function hands it to Gmail, then message_done records
-- the result. A message whose result never came stays 'sending'; only a person puts it back (message_decide 'restore').
create or replace function private.send_check(m crm.message, p_auto boolean) returns void
language plpgsql set search_path = '' as $$
declare
  c     jsonb := private.bot_config();
  v_now timestamp := now() at time zone 'Europe/Warsaw';
begin
  perform pg_advisory_xact_lock(hashtext('crm.message_send'));
  if not exists (select 1 from crm.mailbox) then perform private.raise_err('CR422', 'no_mailbox', 'no mailbox is connected'); end if;
  if exists (select 1 from crm.lead where entry_id = m.entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
  if not coalesce(private.email_valid(m.to_addr), false) then perform private.raise_err('CR422', 'bad_address', 'the recipient address is not valid'); end if;
  if private.sends_today() >= (c ->> 'sendsPerDay')::int then
    perform private.raise_err('CR403', 'send_limit', 'the daily limit of sent e-mails is used up; it starts again at midnight');
  end if;
  if p_auto then
    if extract(hour from v_now) < (c ->> 'hoursFrom')::int or extract(hour from v_now) >= (c ->> 'hoursTo')::int
       or ((c ->> 'workdays')::boolean and extract(isodow from v_now) > 5) then
      perform private.raise_err('CR403', 'outside_hours', 'automatic sending is allowed ' || (c ->> 'hoursFrom') || ':00-' || (c ->> 'hoursTo') || ':00'
        || case when (c ->> 'workdays')::boolean then ', Monday to Friday' else '' end || ' (Warsaw); try again then');
    end if;
    if (select count(*) from crm.message x where x.entry_id = m.entry_id and x.auto and x.status in ('sending', 'sent') and x.decided_at >= private.day_start())
       >= (c ->> 'repliesPerLead')::int then
      perform private.raise_err('CR403', 'reply_limit', 'the daily limit of automatic e-mails to this lead is used up');
    end if;
  end if;
end $$;

-- what the function needs to send a claimed message
create or replace function private.mail_json(m crm.message) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', m.id, 'to', m.to_addr, 'subject', m.subject, 'fromName', c ->> 'fromName',
    'body', m.body || case when c ->> 'signature' <> '' then E'\n\n' || (c ->> 'signature') else '' end,
    'threadId', r.thread_id, 'inReplyTo', r.rfc_id, 'replyGmailId', r.gmail_id, 'auto', m.auto)
  from private.bot_config() c left join crm.message r on r.id = m.reply_to $$;

-- the e-mail or SMS in the lead's history
create or replace function private.message_activity(m crm.message, p_outcome text, p_by smallint) returns void
language plpgsql set search_path = '' as $$
begin
  perform private.ensure_lead(m.entry_id, p_by);
  insert into crm.activity (entry_id, type, outcome, contact_value, subject, body, created_by)
  values (m.entry_id, m.kind, p_outcome, case when m.direction = 'in' then m.from_addr else m.to_addr end, m.subject, m.body, p_by);
  if p_outcome <> 'odbity' then
    update crm.lead set last_contact_at = now(), version = version + 1, updated_at = now(), updated_by = p_by where entry_id = m.entry_id;
  end if;
end $$;

-- A person sends a draft, with the text as they see it (p_patch {to, subject, body}).
create or replace function api.message_claim(p_id int, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_member();
  m    crm.message;
begin
  select * into m from crm.message where id = p_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'message ' || p_id); end if;
  if m.kind <> 'email' or m.status not in ('draft', 'failed') then perform private.raise_err('CR409', 'message_state', 'message is ' || m.status); end if;
  m.to_addr := private.normalize_email(p_patch ->> 'to');
  m.subject := private.patch_text(p_patch, 'subject', 500);
  m.body := private.patch_text(p_patch, 'body', 5000);
  if m.subject is null or m.body is null then perform private.raise_err('CR422', 'invalid_payload', 'to, subject and body are required'); end if;
  perform private.send_check(m, false);
  update crm.message set to_addr = m.to_addr, subject = m.subject, body = m.body, status = 'sending', auto = false, error = null,
    from_addr = (select address from crm.mailbox), decided_by = v_me, decided_at = now()
  where id = p_id returning * into m;
  return private.mail_json(m);
end $$;

-- The result of sending: p_error null = accepted by Gmail.
create or replace function api.message_done(p_id int, p_gmail_id text, p_thread_id text, p_error text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_any();
  m    crm.message;
begin
  select * into m from crm.message where id = p_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'message ' || p_id); end if;
  if m.status <> 'sending' or v_me <> coalesce(m.decided_by, m.created_by) then perform private.raise_err('CR409', 'message_state', 'message is ' || m.status); end if;
  if p_error is null then
    update crm.message set status = 'sent', sent_at = now(), gmail_id = p_gmail_id, thread_id = p_thread_id where id = p_id returning * into m;
    perform private.message_activity(m, 'wyslano', m.created_by);
  elsif m.auto then
    -- nothing went out: the lead's message waits for an answer again
    update crm.message set status = 'rejected', error = left(p_error, 1000) where id = p_id;
    update crm.message set status = 'new' where id = m.reply_to and status = 'handled';
  else
    update crm.message set status = 'failed', error = left(p_error, 1000) where id = p_id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- reject (p_patch {reason}) | sent_by_hand (p_patch {to, subject, body}: an SMS, or an e-mail sent from the person's own mailbox)
-- | restore | handled | reopen
create or replace function api.message_decide(p_id int, p_action text, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_member();
  m    crm.message;
  v_ok boolean;
begin
  select * into m from crm.message where id = p_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'message ' || p_id); end if;
  v_ok := case p_action
    when 'reject' then m.status in ('draft', 'failed')
    when 'sent_by_hand' then m.status in ('draft', 'failed')
    when 'restore' then m.status = 'sending' and m.decided_at < now() - interval '10 minutes'
    when 'handled' then m.status = 'new'
    when 'reopen' then m.status = 'handled' and m.tag is null end;
  if v_ok is null then perform private.raise_err('CR422', 'invalid_payload', 'action'); end if;
  if not v_ok then perform private.raise_err('CR409', 'message_state', 'message is ' || m.status); end if;
  if p_action = 'sent_by_hand' then
    if exists (select 1 from crm.lead where entry_id = m.entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
    update crm.message set status = 'sent', to_addr = coalesce(private.patch_text(p_patch, 'to', 320), to_addr), subject = coalesce(private.patch_text(p_patch, 'subject', 500), subject),
      body = coalesce(private.patch_text(p_patch, 'body', 5000), body), error = null,
      sent_at = now(), decided_by = v_me, decided_at = now() where id = p_id returning * into m;
    perform private.message_activity(m, 'wyslano', m.created_by);
  elsif p_action = 'reject' then
    update crm.message set status = 'rejected', error = private.patch_text(p_patch, 'reason', 1000), decided_by = v_me, decided_at = now() where id = p_id returning * into m;
  else
    update crm.message set status = case p_action when 'restore' then 'draft' when 'handled' then 'handled' else 'new' end where id = p_id returning * into m;
  end if;
  return private.message_json(m);
end $$;

-- The mailbox -----------------------------------------------------------------------------------------------------------------------
create or replace function api.mailbox_set(p_address text, p_token_enc text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me   smallint := private.require_owner();
  v_addr text := private.normalize_email(p_address);
begin
  if p_address is null then
    delete from crm.mailbox where id = 1;
  else
    if not private.email_valid(v_addr) or coalesce(p_token_enc, '') = '' then perform private.raise_err('CR422', 'invalid_payload', 'address and token are required'); end if;
    insert into crm.mailbox (address, token_enc, connected_by, synced_to) values (v_addr, p_token_enc, v_me, now())
    on conflict (id) do update set token_enc = excluded.token_enc, connected_by = v_me, connected_at = now(), error = null, sync_at = null,
      synced_to = case when crm.mailbox.address = excluded.address then crm.mailbox.synced_to else now() end, address = excluded.address;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- The encrypted token for the function. With p_sync it also reserves the look into the mailbox: null when one began within a minute.
create or replace function api.mailbox_use(p_sync boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_any();
  b    crm.mailbox;
begin
  if p_sync then
    update crm.mailbox set sync_at = now() where sync_at is null or sync_at < now() - interval '1 minute' returning * into b;
  else
    select * into b from crm.mailbox;
  end if;
  if b.id is null then return null; end if;
  return jsonb_build_object('address', b.address, 'tokenEnc', b.token_enc, 'since', b.synced_to, 'now', now());
end $$;

-- Which of these Gmail messages ([{id, threadId}]) belong to a conversation of the CRM and are not stored yet?
create or replace function api.mail_unknown(p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_any();
begin
  if jsonb_typeof(p_items) is distinct from 'array' then perform private.raise_err('CR422', 'invalid_payload', 'items must be an array'); end if;
  if jsonb_array_length(p_items) > 1000 then perform private.raise_err('CR413', 'too_many_rows', 'more than 1000 items'); end if;
  return (select coalesce(jsonb_agg(x.id), '[]') from jsonb_to_recordset(p_items) as x(id text, "threadId" text)
          where exists (select 1 from crm.message m where m.thread_id = x."threadId") and not exists (select 1 from crm.message m where m.gmail_id = x.id));
end $$;

-- Stores what was found: [{gmailId, threadId, rfcId, from, to, subject, body, at, tag, own}], oldest first. own = written in Gmail by hand.
-- p_until: everything received before it has been read (null = the look failed, p_error says why).
create or replace function api.mail_in(p_rows jsonb, p_until timestamptz, p_error text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_any();
  r       record;
  o       crm.message; -- the last message sent in the conversation
  m       crm.message;
  v_n     int := 0;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then perform private.raise_err('CR422', 'invalid_payload', 'rows must be an array'); end if;
  if jsonb_array_length(p_rows) > 200 then perform private.raise_err('CR413', 'too_many_rows', 'more than 200 rows'); end if;
  for r in select x.* from jsonb_array_elements(p_rows) with ordinality as j(v, n), jsonb_to_record(j.v) as x("gmailId" text, "threadId" text, "rfcId" text,
             "from" text, "to" text, subject text, body text, at timestamptz, tag text, own boolean) order by j.n loop
    select * into o from crm.message where thread_id = r."threadId" and direction = 'out' order by id desc limit 1;
    continue when o.id is null or r."gmailId" is null;
    insert into crm.message (entry_id, kind, direction, status, from_addr, to_addr, subject, body, tag, reply_to, gmail_id, thread_id, rfc_id, created_by, created_at, sent_at, decided_at)
    values (o.entry_id, 'email', case when r.own then 'out' else 'in' end, case when r.own then 'sent' when r.tag is null then 'new' else 'handled' end,
      left(r."from", 320), left(r."to", 320), left(r.subject, 500), left(coalesce(r.body, ''), 5000), case when not r.own then r.tag end, case when not r.own then o.id end,
      r."gmailId", r."threadId", left(r."rfcId", 1000), case when r.own then (select connected_by from crm.mailbox) end, coalesce(r.at, now()),
      case when r.own then r.at end, case when r.own then r.at end)
    on conflict (gmail_id) do nothing returning * into m;
    continue when not found;
    v_n := v_n + 1;
    if r.own then
      update crm.message set status = 'handled' where thread_id = r."threadId" and status = 'new' and id < m.id;
      perform private.message_activity(m, 'wyslano', m.created_by);
    elsif m.tag = 'bounce' then
      update crm.message set error = 'bounce' where id = o.id;
      perform private.message_activity(m, 'odbity', o.created_by);
    elsif m.tag = 'auto_reply' then
      perform private.write_activity(m.entry_id, 'note', o.created_by, left('Automatyczna odpowiedź na e-mail: ' || m.body, 5000));
    else
      perform private.message_activity(m, 'odpowiedz', o.created_by);
    end if;
  end loop;
  update crm.mailbox set synced_to = coalesce(p_until, synced_to), error = left(p_error, 200) where id = 1;
  return jsonb_build_object('added', v_n);
end $$;

-- For the Clawbot screen --------------------------------------------------------------------------------------------------------------
create or replace function private.bot_today() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('changes', private.bot_changes_today(), 'sends', private.sends_today()) $$;

create or replace function api.bot_panel() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_member();
begin
  return jsonb_build_object('config', private.bot_config() || jsonb_build_object('listId', private.bot_list()),
    'mailbox', (select jsonb_build_object('address', b.address, 'connectedAt', b.connected_at, 'syncedAt', b.synced_to, 'error', b.error) from crm.mailbox b),
    'today', private.bot_today(),
    'open', (select coalesce(jsonb_agg(private.message_json(m) order by m.id), '[]') from (select * from crm.message where status in ('draft', 'sending', 'failed', 'new') order by id limit 200) m),
    'log', (select coalesce(jsonb_agg(jsonb_build_object('at', g.at, 'action', g.action, 'entryId', g.entry_id, 'entryName', e.name, 'detail', g.detail) order by g.id desc), '[]')
            from (select * from crm.bot_log order by id desc limit 100) g left join crm.reg_entry e on e.id = g.entry_id));
end $$;

-- Messages, the newest first: of one lead or of all.
create or replace function api.messages_list(p_entry_id int, p_offset int, p_limit int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_member();
begin
  if p_limit is null or p_limit not between 1 and 200 or p_offset is null or p_offset < 0 then perform private.raise_err('CR422', 'invalid_payload', 'offset/limit'); end if;
  return (select coalesce(jsonb_agg(private.message_json(m) order by m.id desc), '[]') from
    (select * from crm.message where p_entry_id is null or entry_id = p_entry_id order by id desc limit p_limit offset p_offset) m);
end $$;

-- What the bot can do -------------------------------------------------------------------------------------------------------------------
create or replace function private.bot_lead_short(p_entry int) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('id', e.id, 'name', e.name, 'city', e.miasto,
    'status', private.status_name(coalesce(l.status_id, private.default_status())), 'nextStepAt', l.next_step_at, 'nextStepNote', l.next_step_note,
    'lastContactAt', l.last_contact_at, 'doNotContact', case when l.dnc then true end, 'leftRegister', case when not e.in_register then true end,
    'onMyList', exists (select 1 from crm.list_member lm where lm.list_id = private.bot_list() and lm.entry_id = e.id)))
  from crm.reg_entry e left join crm.lead l on l.entry_id = e.id where e.id = p_entry $$;

create or replace function private.bot_message(m crm.message) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('id', m.id, 'kind', m.kind, 'direction', case m.direction when 'in' then 'from_lead' else 'to_lead' end, 'status', m.status,
    'at', coalesce(m.sent_at, m.created_at), 'from', m.from_addr, 'to', m.to_addr, 'subject', m.subject, 'body', m.body, 'problem', m.error, 'tag', m.tag,
    'by', case when m.direction = 'out' then private.member_name(m.created_by) end)) $$;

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

-- p_query {text, city, statusId, nextStepDue, onList (default true)}; contact data is only on the card (bot_lead).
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
  v_rows := api.leads_search(v_f, null, p_offset, 50) -> 'rows';
  return jsonb_build_object('leads', (select coalesce(jsonb_agg(private.bot_lead_short((x ->> 'id')::int) order by n), '[]') from jsonb_array_elements(v_rows) with ordinality as t(x, n)),
    'more', jsonb_array_length(v_rows) = 50);
end $$;

create or replace function api.bot_lead(p_entry_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_bot();
  e    crm.reg_entry;
  l    crm.lead;
begin
  perform private.bot_check_lead(p_entry_id);
  select * into e from crm.reg_entry where id = p_entry_id;
  select * into l from crm.lead where entry_id = p_entry_id;
  return private.bot_lead_short(p_entry_id) || jsonb_strip_nulls(jsonb_build_object(
    'type', case e.entity_type when 1 then 'company' when 2 then 'sole trader with a facility' when 3 then 'public body' when 4 then 'individual practice' else 'group practice' end,
    'nip', e.nip, 'www', e.www, 'postcode', e.kod, 'units', e.nk, 'clinics', e.nz,
    'shortName', l.short_name, 'owner', case when l.owner_id is not null then private.member_name(l.owner_id) end, 'doNotContactReason', l.dnc_reason,
    'tags', (select jsonb_agg(t.name order by t.name) from crm.tag t where t.id = any (l.tags)),
    'emails', to_jsonb(private.lead_emails(p_entry_id)), 'phones', to_jsonb(private.lead_phones(p_entry_id)),
    'contactPeople', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name', c.person_name, 'role', c.person_role, 'contact', c.value, 'note', c.note)) order by c.id)
                      from crm.lead_contact c where c.entry_id = p_entry_id and c.person_name is not null and c.status <> 'invalid'),
    'otherEntriesOfThisCompany', (select nullif(count(*), 0) from crm.reg_entry x where x.account_key = e.account_key and x.id <> e.id),
    'openTasks', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', t.id, 'title', t.title, 'note', t.note, 'dueDate', t.due_date, 'for', private.member_name(t.assignee_id))) order by t.due_date)
                  from crm.task t where t.entry_id = p_entry_id and t.done_at is null),
    'history', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at', a.occurred_at, 'type', a.type, 'result', a.outcome, 'by', private.member_name(a.created_by),
                  'subject', a.subject, 'text', left(a.body, 1000))) order by a.occurred_at desc)
                from (select * from crm.activity where entry_id = p_entry_id order by occurred_at desc limit 30) a),
    'messages', (select jsonb_agg(private.bot_message(m) order by m.id desc) from (select * from crm.message where entry_id = p_entry_id order by id desc limit 20) m)));
end $$;

-- p_patch {statusId, nextStepAt, nextStepNote, dnc (only true), dncReason}
create or replace function api.bot_lead_update(p_entry_id int, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me  smallint := private.require_bot();
  v_bad text;
begin
  perform private.bot_check_lead(p_entry_id);
  if jsonb_typeof(p_patch) is distinct from 'object' or p_patch = '{}' then perform private.raise_err('CR422', 'invalid_payload', 'nothing to change'); end if;
  select k into v_bad from jsonb_object_keys(p_patch) k where k not in ('statusId', 'nextStepAt', 'nextStepNote', 'dnc', 'dncReason') limit 1;
  if v_bad is not null then perform private.raise_err('CR403', 'bot_field', 'the bot may not change ' || left(v_bad, 40)); end if;
  if p_patch ? 'dnc' and p_patch -> 'dnc' <> 'true' then perform private.raise_err('CR403', 'bot_field', 'only a person clears the do-not-contact flag'); end if;
  perform private.bot_change(v_me, 'lead', p_entry_id, concat_ws(', ',
    case when p_patch ->> 'statusId' is not null then 'status: ' || private.status_name((p_patch ->> 'statusId')::smallint) end,
    case when p_patch ? 'nextStepAt' then 'następny krok: ' || coalesce(p_patch ->> 'nextStepAt', 'brak') end, p_patch ->> 'nextStepNote',
    case when p_patch ? 'dnc' then 'nie kontaktować' end, p_patch ->> 'dncReason'));
  perform api.lead_update(p_entry_id, coalesce((select version from crm.lead where entry_id = p_entry_id), 0), p_patch);
  return private.bot_lead_short(p_entry_id);
end $$;

create or replace function api.bot_note(p_entry_id int, p_text text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_bot();
begin
  perform private.bot_check_lead(p_entry_id);
  if nullif(btrim(coalesce(p_text, '')), '') is null then perform private.raise_err('CR422', 'invalid_payload', 'text is required'); end if;
  perform private.bot_change(v_me, 'note', p_entry_id, p_text);
  perform api.activity_add(p_entry_id, jsonb_build_object('type', 'note', 'body', p_text));
  return jsonb_build_object('ok', true);
end $$;

-- A new task {entryId, title, note, dueDate, dueTime, assigneeId}: for the lead's owner unless said otherwise. Or {doneId}: the bot has done its own task.
create or replace function api.bot_task(p_task jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    smallint := private.require_bot();
  v_entry int := (p_task ->> 'entryId')::int;
  t       crm.task;
begin
  if p_task ->> 'doneId' is not null then
    select * into t from crm.task where id = (p_task ->> 'doneId')::bigint and assignee_id = v_me;
    if not found then perform private.raise_err('CR404', 'not_found', 'the bot has no task ' || (p_task ->> 'doneId')); end if;
    perform private.bot_change(v_me, 'task_done', t.entry_id, t.title);
    perform api.task_done(t.id, true);
    return jsonb_build_object('ok', true);
  end if;
  perform private.bot_check_lead(v_entry);
  perform private.bot_change(v_me, 'task', v_entry, p_task ->> 'title');
  return jsonb_build_object('id', api.task_upsert(jsonb_strip_nulls(jsonb_build_object('entryId', v_entry, 'title', p_task ->> 'title', 'note', p_task ->> 'note',
    'dueDate', p_task ->> 'dueDate', 'dueTime', p_task ->> 'dueTime', 'assigneeId', coalesce((p_task ->> 'assigneeId')::smallint,
      (select l.owner_id from crm.lead l join crm.team_member o on o.id = l.owner_id where l.entry_id = v_entry and o.active),
      (select min(o.id) from crm.team_member o where o.role = 'owner' and o.active))))) -> 'id');
end $$;

-- Messages from leads on the bot's list that nobody has answered, with the conversation so far.
create or replace function api.bot_inbox() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me smallint := private.require_bot();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('messageId', m.id, 'lead', private.bot_lead_short(m.entry_id), 'message', private.bot_message(m),
      'before', (select coalesce(jsonb_agg(private.bot_message(b) order by b.id), '[]') from
                  (select * from crm.message x where x.entry_id = m.entry_id and x.id < m.id and x.status in ('sent', 'new', 'handled') order by x.id desc limit 10) b)) order by m.id), '[]')
    from (select x.* from crm.message x join crm.list_member lm on lm.entry_id = x.entry_id and lm.list_id = private.bot_list() where x.status = 'new' order by x.id limit 20) m);
end $$;

-- The bot has read the message and no answer is needed.
create or replace function api.bot_handled(p_id int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me smallint := private.require_bot();
  m    crm.message;
begin
  select * into m from crm.message where id = p_id and status = 'new' for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'no waiting message ' || p_id); end if;
  perform private.bot_check_lead(m.entry_id);
  perform private.bot_change(v_me, 'handled', m.entry_id, m.subject);
  update crm.message set status = 'handled' where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

-- A message to a lead: {kind, to, subject, body, note, replyTo}. It becomes a draft for a person, or is claimed for sending at once when
-- the owner allows it: autonomy 'replies' = answers to a lead's e-mail, 'all' = also the first e-mail. An SMS is always a draft.
create or replace function api.bot_message(p_entry_id int, p_message jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me   smallint := private.require_bot();
  v_kind text := p_message ->> 'kind';
  v_aut  text := private.bot_config() ->> 'autonomy';
  v_auto boolean;
  r      crm.message; -- the lead's message being answered
  m      crm.message;
begin
  perform private.bot_check_lead(p_entry_id);
  if coalesce(v_kind, '') not in ('email', 'sms') then perform private.raise_err('CR422', 'invalid_payload', 'kind must be email or sms'); end if;
  if exists (select 1 from crm.lead where entry_id = p_entry_id and dnc) then perform private.raise_err('CR403', 'lead_dnc', 'the lead is marked do not contact'); end if;
  m.entry_id := p_entry_id; m.kind := v_kind;
  m.subject := private.patch_text(p_message, 'subject', 500);
  m.body := private.patch_text(p_message, 'body', 5000);
  m.note := private.patch_text(p_message, 'note', 1000);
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
    m.to_addr := coalesce(private.normalize_email(p_message ->> 'to'), (private.lead_emails(p_entry_id))[1]);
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
  update crm.message x set to_addr = m.to_addr, subject = m.subject, body = m.body, note = m.note, reply_to = m.reply_to, created_at = now(), error = null
  where x.id = (select d.id from crm.message d where d.entry_id = p_entry_id and d.kind = v_kind and d.status = 'draft' and d.created_by = v_me order by d.id desc limit 1 for update)
  returning x.id into m.id;
  if not found then
    insert into crm.message (entry_id, kind, direction, status, to_addr, subject, body, note, reply_to, created_by)
    values (p_entry_id, v_kind, 'out', 'draft', m.to_addr, m.subject, m.body, m.note, m.reply_to, v_me) returning id into m.id;
  end if;
  update crm.message set status = 'handled' where id = r.id and status = 'new';
  if v_auto then
    update crm.message set status = 'sending', auto = true, decided_by = null, decided_at = now(), from_addr = (select address from crm.mailbox) where id = m.id;
  end if;
  select * into m from crm.message where id = m.id;
  return jsonb_build_object('id', m.id, 'state', m.status) || case when v_auto then jsonb_build_object('mail', private.mail_json(m)) else '{}'::jsonb end;
end $$;

select private.apply_api_grants();
