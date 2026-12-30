-- "To różne podmioty" on an account_check separates people as well. When a hospital's NIP was copied by several practitioners, a reject
-- used to detach only the hospital and left the different people together in one account.

-- Entries to detach when an account_check proposal is rejected. An account that mixes companies / public bodies (types 1, 3) with
-- practices: the minority group (ties: the practices are the minority). When the companies are the minority, the entries that remain
-- are judged in the same call like an account without a company, so the practices of other people leave too. An account without a
-- company: the individual practices of somebody else than the reference person (the JDG's names, else the account primary), as
-- described in 20261115101000_api_validation.sql. Twin of derive.ts detachedPractices for accounts without a company.
create or replace function private.minority_entries(p_account_key text) returns int[]
language plpgsql stable set search_path = '' as $$
declare
  v_ids     int[];
  v_out     int[] := '{}';
  v_prim    int;
  v_has_jdg boolean;
  v_ref     text[];
begin
  if exists (select 1 from crm.reg_entry where account_key = p_account_key and entity_type in (1, 3)) then
    with grp as (select id, (entity_type in (1, 3)) as big from crm.reg_entry where account_key = p_account_key),
         cnt as (select count(*) filter (where big) as n_big, count(*) filter (where not big) as n_small from grp)
    select coalesce(array_agg(g.id order by g.id), '{}'::int[]) into v_ids from grp g, cnt c where g.big = (c.n_big < c.n_small);
    if not exists (select 1 from crm.reg_entry where id = any (v_ids) and entity_type in (1, 3)) then return v_ids; end if;
    -- the companies / public bodies leave; the rest is judged below as an account without a company
    v_out := v_ids;
  end if;
  if cardinality(v_out) = 0 then
    select e.id into v_prim from crm.reg_entry e where e.account_key = p_account_key and e.is_account_primary limit 1;
  else
    -- the primary the rest will have after the split (the order of private.recompute_accounts)
    select e.id into v_prim from crm.reg_entry e where e.account_key = p_account_key and e.id <> all (v_out)
    order by (e.kind <> 'p'),
             (case when coalesce(e.tel, '') <> '' then 4 else 0 end
              + case when coalesce(e.email, '') <> '' or cardinality(coalesce(e.emails, '{}')) > 0 then 2 else 0 end
              + case when coalesce(e.www, '') <> '' then 1 else 0 end) desc,
             private.hex16(e.key_hash) limit 1;
  end if;
  v_has_jdg := exists (select 1 from crm.reg_entry where account_key = p_account_key and entity_type = 2);
  select coalesce(array_agg(e.name), '{}'::text[]) into v_ref from crm.reg_entry e
  where e.account_key = p_account_key and (case when v_has_jdg then e.entity_type = 2 else e.id = v_prim end);
  with pr as (
         select e.id, e.src, e.name, coalesce(e.id = v_prim, false) as prim,
                private.licence((b.recs::jsonb) -> e.id::text -> 'd' ->> 'npwz') as lic
         from crm.reg_entry e left join crm.reg_detail_block b on b.block_no = (e.id >> 5)
         where e.account_key = p_account_key and e.entity_type = 4),
       refl as (select pr.src, pr.lic from pr
                where pr.lic is not null
                  and (case when v_has_jdg
                            then exists (select 1 from unnest(v_ref) r
                                         where private.tokens_nest(private.person_tokens(r), private.person_tokens(pr.name))
                                            or private.tokens_nest(private.person_tokens(pr.name), private.person_tokens(r)))
                            else pr.prim end)),
       -- the reference entries: with no JDG the account primary, a practice when it is of type 4 (VAL-R6-1)
       refe as (select e.name, (e.entity_type = 4) as prac, e.src,
                       private.licence((b.recs::jsonb) -> e.id::text -> 'd' ->> 'npwz') as lic
                from crm.reg_entry e left join crm.reg_detail_block b on b.block_no = (e.id >> 5)
                where e.account_key = p_account_key and (case when v_has_jdg then e.entity_type = 2 else e.id = v_prim end))
  select v_out || coalesce(array_agg(pr.id order by pr.id), '{}'::int[]) into v_ids
  from pr
  where (v_has_jdg or not pr.prim)
    and not exists (select 1 from refl where refl.src = pr.src and refl.lic = pr.lic)
    -- nest-only between two practices of one profession with different valid licence numbers (VAL-R6-1)
    and not exists (select 1 from refe r
                    where private.same_person(r.name, pr.name, r.prac and r.src = pr.src and r.lic is not null and pr.lic is not null and r.lic <> pr.lic));
  return v_ids;
end $$;

-- Applies private.minority_entries to one account. Each entry gets an own account, but the individual practices of one person (same
-- licence number of a profession, or names that nest) go to one new account together. A shared first name alone is not enough here.
create or replace function private.split_account(p_account_key text, p_me smallint) returns void
language plpgsql set search_path = '' as $$
declare
  v_ids  int[] := private.minority_entries(p_account_key);
  v_done int[] := '{}';
  v_keys text[] := '{}';
  v_to   text;
  x      record;
begin
  for x in select e.id, e.src, e.name, e.entity_type, private.licence((b.recs::jsonb) -> e.id::text -> 'd' ->> 'npwz') as lic
           from crm.reg_entry e left join crm.reg_detail_block b on b.block_no = (e.id >> 5)
           where e.id = any (v_ids) order by e.id loop
    v_to := null;
    if x.entity_type = 4 then
      select e.account_key into v_to
      from crm.reg_entry e left join crm.reg_detail_block b on b.block_no = (e.id >> 5)
      where e.id = any (v_done) and e.entity_type = 4
        and ((e.src = x.src and private.licence((b.recs::jsonb) -> e.id::text -> 'd' ->> 'npwz') = x.lic)
             or private.same_person(e.name, x.name, true))
      order by e.id limit 1;
    end if;
    if v_to is null then
      v_keys := v_keys || private.account_link(x.id, 'detach', null, 'odrzucono propozycję: różne podmioty', p_me);
    else
      v_keys := v_keys || private.account_link(x.id, 'attach', v_to, 'odrzucono propozycję: różne podmioty; ta sama osoba', p_me);
    end if;
    v_done := v_done || x.id;
  end loop;
  if cardinality(v_keys) > 0 then perform private.recompute_accounts(v_keys); end if;
end $$;

-- Unchanged except for the reject branch of account_check, which calls private.split_account.
create or replace function api.val_decide(p_id int, p_decision jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me      smallint := private.require_member();
  p         crm.val_proposal;
  d         text := p_decision ->> 'decision';
  v_note    text := private.patch_text(p_decision, 'note', 2000);
  v_members text[];
  v_net     int;
  v_name    text;
  v_keys    text[] := '{}';
  v_k       text;
  v_entry   int;
  v_target  text;
  v_lic     text;
  v_src     smallint;
  v_lic_keys text[];
begin
  select * into p from crm.val_proposal where id = p_id for update;
  if not found then perform private.raise_err('CR404', 'not_found', 'proposal ' || p_id); end if;

  if d = 'accept' then
    v_members := p.members;
    if jsonb_typeof(p_decision -> 'memberKeys') = 'array' then
      select array_agg(x) into v_members from jsonb_array_elements_text(p_decision -> 'memberKeys') x;
      if v_members is null or not (v_members <@ p.members) then
        perform private.raise_err('CR422', 'invalid_payload', 'memberKeys must be members of the proposal');
      end if;
    end if;
    if p.kind in ('email', 'domain', 'www', 'phone', 'partner') then
      if cardinality(v_members) < 2 then perform private.raise_err('CR422', 'invalid_payload', 'memberKeys: at least two accounts'); end if;
      if p_decision ->> 'networkId' is not null then
        v_net := (p_decision ->> 'networkId')::int;
        if not exists (select 1 from crm.network where id = v_net) then perform private.raise_err('CR404', 'not_found', 'network ' || v_net); end if;
      else
        v_name := coalesce(private.patch_text(p_decision, 'newNetworkName', 200),
          (select e.name from crm.reg_entry e where e.account_key = v_members[1] order by e.is_account_primary desc, e.id limit 1),
          'Sieć ' || p.id);
        begin
          insert into crm.network (name, created_by) values (v_name, v_me) returning id into v_net;
        exception when unique_violation then
          if p_decision ->> 'newNetworkName' is not null then
            perform private.raise_err('CR409', 'duplicate_name', 'a network with this name exists');
          end if;
          insert into crm.network (name, created_by) values (v_name || ' #' || p.id, v_me) returning id into v_net;
        end;
      end if;
      insert into crm.network_member (account_key, network_id, added_by)
      select x, v_net, v_me from unnest(v_members) x
      on conflict (account_key) do update set network_id = excluded.network_id, added_by = excluded.added_by, added_at = now();
      update crm.network set updated_at = now() where id = v_net;
      for v_k in select unnest(v_members) loop
        select e.id into v_entry from crm.reg_entry e where e.account_key = v_k order by e.is_account_primary desc, e.id limit 1;
        if v_entry is not null then
          perform private.write_activity(v_entry, 'validation', v_me,
            'Sieć: ' || (select name from crm.network where id = v_net) || ' (propozycja: ' || p.kind || ' ' || left(p.match_value, 80) || ')');
        end if;
      end loop;
    else
      -- accounts queue: "to ten sam podmiot". Entries of one person under different NIPs are merged into one account.
      if p.kind = 'person' and cardinality(v_members) > 1 then
        -- safeguard (VAL-R2-1): a group practice is never merged into a person's account, however the proposal was built
        if exists (select 1 from crm.reg_entry e where e.account_key = any (v_members) and e.entity_type = 5) then
          perform private.raise_err('CR422', 'invalid_payload', 'a group practice cannot be merged as "the same person"; use the partner link');
        end if;
        -- VAL-R3-2: an account that mixes a company / public body (1, 3) with practices, or that holds a practice of the same
        -- profession under another licence number and another person's name, carries other people's entries: the team resolves it first ("Rozdziel ten
        -- wpis" or the account_check proposal). The import's ACCOUNT_CHECK bit (19) counts only while the account still has
        -- more than one entry and its account_check proposal is undecided: after a split the stale bit no longer refuses (VAL-R4-2).
        v_lic := substring(p.match_value from '^npwz:[a-z]+:(.+)$');
        v_src := case split_part(p.match_value, ':', 2) when 'lek' then 1 when 'piel' then 3 when 'fizjo' then 5 when 'diag' then 7 end;
        if v_lic is null or v_src is null then
          perform private.raise_err('CR422', 'invalid_payload', 'person proposal value must be npwz:<profession>:<number>');
        end if;
        -- Only member accounts that hold a practice with this licence count (RD2-1): only those practices move, so an account
        -- the person was split out of (it keeps someone else's practice) no longer refuses.
        select coalesce(array_agg(distinct x.account_key), '{}'::text[]) into v_lic_keys
        from private.person_practices(v_members, v_src) x where x.npwz = v_lic;
        if exists (select 1 from crm.reg_entry e where e.account_key = any (v_lic_keys) group by e.account_key
                   having (bool_or(e.entity_type in (1, 3)) and bool_or(e.entity_type in (4, 5)))
                       or (bool_or((e.qflags & 524288) <> 0) and count(*) > 1
                           and not exists (select 1 from crm.val_proposal a where a.kind = 'account_check' and a.status in (1, 2)
                                             and e.account_key = any (a.members))))
           -- a practice of the same profession under another licence number counts only when its holder is somebody else by
           -- name: one person may hold two numbers of one register (doctor and dentist, nurse and midwife), and the split
           -- (private.minority_entries) uses the same name rule, so "split first" always has something to split (RD2-2)
           or exists (select 1 from private.person_practices(v_lic_keys, v_src) x
                      join crm.reg_entry xe on xe.id = x.id
                      where private.licence(x.npwz) <> v_lic
                        and not exists (select 1 from private.person_practices(v_lic_keys, v_src) h join crm.reg_entry he on he.id = h.id
                                        where h.npwz = v_lic and private.same_person(he.name, xe.name, true))) then
          perform private.raise_err('CR422', 'account_check_first',
            'a member account holds entries of other people or of a company: split that account first, then accept');
        end if;
        -- VAL-R4-1: the target is a member account that holds a practice with this licence; first one whose entries all belong
        -- to that person (their names nest with a holder's name: no other person's JDG, practice or company), then (VAL-R3-3)
        -- a valid-NIP account (n:), then the account with more entries, then the key
        with lic as (select x.id, x.account_key from private.person_practices(v_members, v_src) x where x.npwz = v_lic),
             holder as (select e.name from crm.reg_entry e where e.id in (select lic.id from lic)),
             -- practices of the profession under another valid licence number: nest-only against a holder (VAL-R6-1)
             other as (select x.id from private.person_practices(v_members, v_src) x where private.licence(x.npwz) is not null and private.licence(x.npwz) <> v_lic),
             cand as (select e.account_key as k, count(*) as n,
                             bool_and(exists (select 1 from holder h where private.same_person(h.name, e.name, e.id in (select other.id from other)))) as clean
                      from crm.reg_entry e where e.account_key in (select lic.account_key from lic) group by e.account_key)
        select cand.k into v_target from cand order by cand.clean desc, (cand.k like 'n:%') desc, cand.n desc, cand.k limit 1;
        if v_target is null then
          perform private.raise_err('CR422', 'invalid_payload', 'no practice with this licence number in the member accounts');
        end if;
        -- only the person's own practices move (those carrying the licence number), never whole accounts (VAL-R3-2)
        for v_entry in select x.id from private.person_practices(v_members, v_src) x where x.npwz = v_lic and x.account_key <> v_target loop
          v_keys := v_keys || private.account_link(v_entry, 'attach', v_target, 'potwierdzona ta sama osoba (' || left(p.match_value, 60) || ')', v_me);
        end loop;
        if cardinality(v_keys) = 0 then
          perform private.raise_err('CR422', 'invalid_payload', 'no practice with this licence number outside the target account');
        end if;
        perform private.recompute_accounts(v_keys);
      else
        for v_k in select unnest(v_members) loop
          select e.id into v_entry from crm.reg_entry e where e.account_key = v_k order by e.is_account_primary desc, e.id limit 1;
          if v_entry is not null then
            perform private.write_activity(v_entry, 'validation', v_me, 'Potwierdzono: to ten sam podmiot (' || p.kind || ' ' || left(p.match_value, 80) || ')');
          end if;
        end loop;
      end if;
    end if;
    update crm.val_proposal set status = 1, decided_members = v_members, new_members = '{}', decided_by = v_me,
      decided_at = now(), note = v_note, network_id = v_net where id = p_id returning * into p;

  elsif d = 'reject' then
    if p.kind = 'account_check' then
      -- one NIP, different subjects: private.minority_entries says who leaves, every person gets an own account
      for v_k in select unnest(p.members) loop
        perform private.split_account(v_k, v_me);
      end loop;
    else
      for v_k in select unnest(p.members) loop
        select e.id into v_entry from crm.reg_entry e where e.account_key = v_k order by e.is_account_primary desc, e.id limit 1;
        if v_entry is not null then
          perform private.write_activity(v_entry, 'validation', v_me, 'Odrzucono propozycję: ' || p.kind || ' ' || left(p.match_value, 80));
        end if;
      end loop;
    end if;
    update crm.val_proposal set status = 2, decided_members = members, new_members = '{}', decided_by = v_me,
      decided_at = now(), note = v_note where id = p_id returning * into p;

  elsif d = 'reopen' then
    update crm.val_proposal set status = 0, new_members = '{}', decided_members = null, decided_by = null, decided_at = null,
      note = null where id = p_id returning * into p;
  else
    perform private.raise_err('CR422', 'invalid_payload', 'decision must be accept|reject|reopen');
  end if;
  return private.proposal_json(p);
end $$;

select private.apply_api_grants();
