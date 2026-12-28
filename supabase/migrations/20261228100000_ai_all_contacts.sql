-- Claude sees every contact of an entry (SPEC 4.7a). Network proposals are built from all e-mails and phone numbers of an entry, but
-- Claude was shown only the first of each: on the real register 677 of 1 747 network cards had an account whose shared contact it
-- could not see, and it answered "unsure".

-- One register entry; keys without a value are left out. As before, plus other_emails and other_phones: contacts that are not
-- already in email / phone. A local number without an area code appears in other_phones in its full form.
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
    'email', left(e.email, 200),
    'other_emails', (select jsonb_agg(left(x, 200) order by o) from unnest(e.emails) with ordinality u(x, o)
                     where lower(btrim(x)) <> lower(btrim(coalesce(e.email, '')))),
    'phone', left(e.tel, 100),
    'other_phones', (select jsonb_agg(n::text order by o) from unnest(e.nums) with ordinality u(n, o)
                     where strpos(regexp_replace(coalesce(e.tel, ''), '\D', '', 'g'), n::text) = 0),
    'www', left(e.www, 200),
    'left_register', case when not e.in_register then true end))
  from (select (select (b.recs::jsonb) -> e.id::text from crm.reg_detail_block b where b.block_no = (e.id >> 5)) as rec) r $$;

-- Answers that still wait for a decision and were given without contacts Claude would see now are dropped (status 2 = no answer), so
-- these items can be assessed again. Decisions already made, by Claude or by a person, and undone answers stay as they are.
update crm.ai_assessment a set status = 2
where a.status = 1 and a.applied_at is null and a.undone_at is null
  and (exists (select 1 from crm.val_proposal p join crm.reg_entry e on e.account_key = any (p.members)
               where p.id = a.proposal_id and p.status = 0 and private.ai_entry(e) ?| array['other_emails', 'other_phones'])
    or exists (select 1 from crm.reg_entry e left join crm.lead l on l.entry_id = e.id
               where e.id = a.entry_id and l.validation is null and private.ai_entry(e) ?| array['other_emails', 'other_phones']));

select private.apply_api_grants();
