-- A cancelled cross-annotation panel can have answers without a complete set of raters.
alter table private.quality_items add column partial boolean not null default false;

create or replace function private.close_assignments(p_id uuid, p_group boolean, p_cancel boolean)
returns void language plpgsql set search_path = pg_catalog as $$
declare
  dataset uuid;
  targets uuid[];
  quality boolean;
begin
  select d.id into dataset from public.datasets d join private.assignments a on a.dataset_id=d.id
    where (case when p_group then a.bulk_id else a.id end)=p_id
      and private.dataset_access(d.id,'admin')
    limit 1 for no key update of d;
  if not found then raise exception 'not_allowed'; end if;

  select array_agg(a.id), bool_or(b.id is not null) into targets, quality
  from private.assignments a left join private.quality_batches b on b.id=a.bulk_id
  where a.dataset_id=dataset and (case when p_group then a.bulk_id else a.id end)=p_id;
  if targets is null then raise exception 'Assignment no longer available.'; end if;

  if quality then
    if p_group is not true then
      raise exception 'Quality assignments must be % as a group.', case when p_cancel then 'cancelled' else 'deleted' end;
    end if;
    perform 1 from private.quality_items where batch=p_id order by sample for update;
  end if;
  perform 1 from private.assignment_items where assignment_id=any(targets)
    order by assignment_id, sample_index for update;

  if not p_cancel then
    if exists(select from private.assignments where id=any(targets) and cancelled_at is not null)
      or exists(select from private.assignment_items where assignment_id=any(targets)
        and (checked_at is not null or quality_draft is not null)) then
      raise exception 'Cannot delete cancelled assignments or assignments with checked samples or saved drafts.';
    end if;
    delete from private.assignments where id=any(targets);
    if quality then
      delete from private.quality_batches where id=p_id and dataset_id=dataset;
    end if;
    return;
  end if;

  if not exists(select from private.assignment_items where assignment_id=any(targets) and checked_at is null)
    then raise exception 'No remaining checks to cancel.'; end if;
  if not exists(select from private.assignment_items where assignment_id=any(targets) and checked_at is not null)
    then raise exception 'Only assignments with checks can be cancelled.'; end if;

  if quality then
    -- Removing a shared task would cascade to every private answer for that sample.
    if exists(select from private.assignment_items where assignment_id=any(targets)
        and checked_at is null and quality_draft is not null) then
      raise exception 'Submit saved drafts before cancelling this group.';
    end if;

    -- The shared task is locked. Keep the original panel in history, but only
    -- compare submitted answers and never count a missing reviewer as a vote.
    with handed_off as (
      insert into private.quality_actions(batch,sample,version,action,details)
      select q.batch,q.sample,q.version,'cancel_group',jsonb_build_object(
        'reviewers',q.reviewers,'note','Group cancelled. Partial submissions sent to an independent admin.')
      from private.quality_items q
      where q.batch=p_id and q.state='collecting' and exists(
        select from private.quality_answers r where r.batch=q.batch and r.sample=q.sample)
      returning batch,sample
    )
    update private.quality_items q set partial=true, state='review', ready_at=now(), version=q.version+1,
      reviewers=array(select r from unnest(q.reviewers) r where exists(
        select from private.quality_answers a where a.batch=q.batch and a.sample=q.sample and a.reviewer=r))
    from handed_off h where q.batch=h.batch and q.sample=h.sample;

    -- Only samples without a submission are available for reassignment.
    delete from private.quality_items where batch=p_id and state='collecting';
  else
    -- Release only the outgoing assignee's lease on an unchecked sample.
    update private.samples s set locked_by=null, locked_until=null, lock_token=null
    from private.assignment_items i join private.assignments a on a.id=i.assignment_id
    where i.assignment_id=any(targets) and i.checked_at is null
      and s.id=i.sample_id and s.locked_by=a.assignee;
  end if;

  -- Removing only pending links makes the samples available to existing allocation queries.
  with removed as (
    delete from private.assignment_items where assignment_id=any(targets) and checked_at is null
    returning assignment_id, sample_id
  )
  update private.assignments a set cancelled_at=now(), released=r.n
    from (select i.assignment_id, count(s.id) as n from removed i
      left join private.samples s on s.id=i.sample_id and s.deleted_at is null
      group by i.assignment_id) r
    where a.id=r.assignment_id;
end $$;

create or replace function private.guard_cancelled_check() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  if exists(select from private.assignments a
      left join private.quality_items q on q.batch=a.bulk_id and q.sample=old.sample_id
      where a.id=old.assignment_id and (q.partial or
        (a.cancelled_at is not null and not coalesce(a.assignee=any(q.requested),false)))) then
    raise exception 'Assignment cancelled.';
  end if;
  return new;
end $$;

create or replace function public.quality_task_page(p_assignment uuid,p_after integer,p_view text,p_search text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare task private.assignments;
begin
  select * into task from private.assignments where id=p_assignment and assignee=auth.uid()
    and private.dataset_access(dataset_id,'reviewer');
  if not found then raise exception 'not_allowed'; end if;
  return jsonb_build_object('pending',case when p_after=-1 then (
    select count(*) from private.assignment_items i
    join private.quality_items q on q.batch=task.bulk_id and q.sample=i.sample_id
    join public.samples s on s.id=i.sample_id and s.deleted_at is null
    where i.assignment_id=task.id and auth.uid()=any(q.requested) and nullif(q.feedback,'') is not null
  ) else 0 end, 'rows',(select coalesce(jsonb_agg(t order by t.sample_index),'[]') from (
    select s.sample_index,s.id,s.language,i.checked_at,coalesce(a.revision,0) revision,
      i.checked_at is not null and not q.partial and task.cancelled_at is null and q.manager is null and s.approved_at is null
        and s.version=coalesce(q.applied_version,q.source_version)
        and (s.locked_until is null or s.locked_until<=now())
        and not auth.uid()=any(q.requested) as can_edit,
      case when auth.uid()=any(q.requested) then q.feedback end feedback,
      jsonb_build_object('text',q.source_text,'annotations',case when q.mode='Blind' then '[]'::jsonb else q.original end) source,
      coalesce(i.quality_draft,a.body) draft
    from private.assignment_items i join public.samples s on s.id=i.sample_id
    join private.quality_items q on q.batch=task.bulk_id and q.sample=s.id
    left join lateral (select * from private.quality_answers where batch=q.batch and sample=q.sample and reviewer=auth.uid()
      order by revision desc limit 1) a on true
    where i.assignment_id=p_assignment and i.sample_index>p_after and s.deleted_at is null
      and case when auth.uid()=any(q.requested) and nullif(q.feedback,'') is not null then 'revision'
        when i.checked_at is null then 'pending' else 'checked' end = p_view
      and (p_search='' or s.id::text=p_search or strpos(q.source_text,p_search)>0
        or strpos('#'||lpad((i.sample_index::bigint+1)::text,greatest(5,length((i.sample_index::bigint+1)::text)),'0'),p_search)>0)
    order by i.sample_index limit 51) t));
end $$;

create or replace function public.quality_tasks(p_assignment uuid,p_after integer default -1)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare task private.assignments;
begin
  select * into task from private.assignments where id=p_assignment and assignee=auth.uid()
    and private.dataset_access(dataset_id,'reviewer');
  if not found then raise exception 'not_allowed'; end if;
  return (select coalesce(jsonb_agg(t order by t.sample_index),'[]') from (
    select s.sample_index,s.id,s.language,i.checked_at,coalesce(a.revision,0) revision,
      i.checked_at is not null and not q.partial and task.cancelled_at is null and q.manager is null and s.approved_at is null
        and s.version=coalesce(q.applied_version,q.source_version)
        and (s.locked_until is null or s.locked_until<=now())
        and not auth.uid()=any(q.requested) as can_edit,
      case when auth.uid()=any(q.requested) then q.feedback end feedback,
      jsonb_build_object('text',q.source_text,'annotations',case when q.mode='Blind' then '[]'::jsonb else q.original end) source,
      coalesce(i.quality_draft,a.body) draft
    from private.assignment_items i join public.samples s on s.id=i.sample_id
    join private.quality_items q on q.batch=task.bulk_id and q.sample=s.id
    left join lateral (select * from private.quality_answers where batch=q.batch and sample=q.sample and reviewer=auth.uid()
      order by revision desc limit 1) a on true
    where i.assignment_id=p_assignment and i.sample_index>p_after and s.deleted_at is null
    order by i.sample_index limit 200) t);
end $$;

-- Partial submissions go to project admins only. Ordinary QC retains its batch manager list.
create or replace function public.decide_quality(p_batch uuid,p_sample uuid,p_version integer,p_action text,
  p_body jsonb default null,p_note text default '',p_reviewers uuid[] default '{}')
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
  q private.quality_items;
  b private.quality_batches;
  project uuid;
  body jsonb;
begin
  select * into b from private.quality_batches where id=p_batch;
  select project_id into project from public.datasets where id=b.dataset_id;
  if not private.has_role(project,'reviewer') then raise exception 'not_allowed'; end if;
  select * into q from private.quality_items where batch=p_batch and sample=p_sample for update;
  if not found or q.state not in ('review','resubmitted') or auth.uid()=any(q.reviewers) then raise exception 'not_allowed'; end if;
  if q.partial then
    if not private.has_role(project,'admin') or p_action='request' then raise exception 'not_allowed'; end if;
  elsif not auth.uid()=any(private.qc_managers(project,b.config)) then
    raise exception 'not_allowed';
  end if;
  if q.version is distinct from p_version then raise exception 'stale_version'; end if;
  if p_action='request' then
    if exists(select from unnest(p_reviewers) r where not exists(select from public.project_members m
        where m.project_id=project and m.user_id=r and m.role<='reviewer')) then raise exception 'Reviewer unavailable.'; end if;
    if nullif(btrim(p_note),'') is null or coalesce(cardinality(p_reviewers),0)=0 or not p_reviewers <@ q.reviewers
      then raise exception 'Choose reviewers and provide feedback.'; end if;
    update private.quality_items set state='revision',requested=p_reviewers,feedback=p_note,version=version+1,decision=null
      where batch=p_batch and sample=p_sample;
  elsif p_action in ('save','approve') then
    if jsonb_typeof(p_body->'annotations') is distinct from 'array' then raise exception 'invalid_sample'; end if;
    body:=private.qc_body(project,p_body,q.original);
    if p_action='approve' then
      perform private.qc_apply(q,body,true);
    else
      update private.quality_items set decision=body,version=version+1 where batch=p_batch and sample=p_sample;
    end if;
  else raise exception 'Invalid decision.'; end if;
  insert into private.quality_actions(batch,sample,version,action,details)
    values(p_batch,p_sample,q.version,p_action,jsonb_build_object('body',body,'note',p_note,'reviewers',p_reviewers));
end $$;

create or replace function public.quality_batches(p_project uuid) returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(b)||jsonb_build_object('dataset',d.name,
    'orphaned',case when private.has_role(p_project,'admin') then (select coalesce(jsonb_agg(jsonb_build_object(
      'sample',q.sample,'index',s.sample_index,'reviewer',r.id,'version',q.version,'shared',q.mode<>'Single',
      'reviewers',q.reviewers,'revision',q.state='revision')),'[]')
      from private.quality_items q join public.samples s on s.id=q.sample
      cross join lateral unnest(case when q.state='revision' then q.requested else q.reviewers end) r(id)
      where q.batch=b.id and q.state in ('collecting','revision')
      and not exists(select from public.project_members m where m.project_id=p_project and m.user_id=r.id and m.role<='reviewer')
      and (q.state='revision' or not exists(select from private.quality_answers a
        where a.batch=q.batch and a.sample=q.sample and a.reviewer=r.id))) else '[]'::jsonb end,
    'participants',(select array_agg(distinct assignee) from private.assignments where bulk_id=b.id),
    'needs_admin',(select count(*) from private.quality_items q
      where q.batch=b.id and q.partial and q.state='review' and not exists(
        select from public.project_members m where m.project_id=p_project and m.role<='admin'
          and not m.user_id=any(q.reviewers))),
    'uncovered',(select count(*) from private.quality_items q
      where q.batch=b.id and q.state in ('review','resubmitted')
        and not q.partial and q.reviewers @> private.qc_managers(p_project,b.config)),
    'pending',(select count(*) from private.quality_items q where q.batch=b.id and q.state in ('review','resubmitted')
      and not auth.uid()=any(q.reviewers) and case when q.partial then private.has_role(p_project,'admin')
        else auth.uid()=any(private.qc_managers(p_project,b.config)) end)) order by b.created_at desc),'[]')
  from private.quality_batches b join public.datasets d on d.id=b.dataset_id
  where d.project_id=p_project and private.has_role(p_project,'reviewer') and
    (private.has_role(p_project,'admin') or auth.uid()=any(private.qc_managers(p_project,b.config)))
$$;

-- Partial panels appear in the review queue but never in agreement research or random audit rates.
create or replace function public.quality_report(p_batch uuid,p_after integer default -1,p_scope text default 'all')
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  perform private.check_quality_report(p_batch);
  if p_scope='revision' then
    return (select to_jsonb(coalesce(sum(q.version),0)) from private.quality_items q
      where q.batch=p_batch and q.state<>'collecting');
  end if;
  if p_scope='index' then
    return (select coalesce(jsonb_agg(t order by t.sample_index),'[]') from (
      select q.sample,s.sample_index,q.version,q.state,q.reviewers,q.manager,q.audit,q.disputed,q.flagged,q.partial,
        array(select distinct tag->>'label' from (
          select q.original as tags union all
          select a.body->'annotations' from private.quality_answers a where a.batch=q.batch and a.sample=q.sample
        ) bodies cross join lateral jsonb_array_elements(bodies.tags) tag) labels
      from private.quality_items q join public.samples s on s.id=q.sample
      where q.batch=p_batch and q.state<>'collecting' and (q.state<>'applied' or q.manager is not null)
        and s.sample_index>p_after
      order by s.sample_index limit 200) t);
  end if;
  return (select coalesce(jsonb_agg(t order by t.sample_index),'[]') from (
    select q.*,s.sample_index,s.language,
      case when q.applied_version is not null and q.state<>'applied' then
        jsonb_build_object('text',s.text,'annotations',s.annotations,'version',s.version) end current_sample,
      (select jsonb_agg(case when p_scope='metrics' then jsonb_build_object(
          'reviewer',a.reviewer,'revision',a.revision,'submitted_at',a.submitted_at,
          'body',a.body - case when a.body->>'text'=q.source_text then 'text' else '' end
                        - case when a.body->'annotations'=q.original then 'annotations' else '' end)
        else to_jsonb(a) end order by a.revision,a.reviewer) from private.quality_answers a
        where a.batch=q.batch and a.sample=q.sample and (p_scope<>'metrics' or a.revision=1)) answers,
      case when p_scope='metrics' then '[]'::jsonb else
        (select coalesce(jsonb_agg(h order by h.version),'[]') from private.quality_actions h
        where h.batch=q.batch and h.sample=q.sample) end history
    from private.quality_items q join public.samples s on s.id=q.sample
    where q.batch=p_batch and q.state<>'collecting' and (p_scope='detail' or s.sample_index>p_after)
      and case p_scope when 'detail' then s.sample_index=p_after
        when 'metrics' then q.mode<>'Single' and not q.partial
        when 'agreement' then q.mode<>'Single' and not q.partial
        when 'queue' then q.state<>'applied' or q.manager is not null
        when 'all' then true else false end
    order by s.sample_index limit 200) t);
end $$;

create or replace function public.quality_audit(p_batch uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  perform private.check_quality_report(p_batch);
  return (
    with items as materialized (
      select q.sample,q.reviewers,q.manager,q.decision,q.disputed,q.ready_at,q.applied_at,
        q.partial,not q.partial and not q.disputed and not q.flagged as eligible,q.audit,
        exists(select from private.quality_actions h where h.batch=q.batch and h.sample=q.sample
          and h.action='request') as requested
      from private.quality_items q where q.batch=p_batch and q.state<>'collecting'
    ), scores as (
      select i.sample,a.reviewer,i.eligible and i.audit as audited,
        a.body->>'text'=i.decision->>'text' as aligned,
        jsonb_array_length(a.body->'annotations')+jsonb_array_length(i.decision->'annotations') as total,
        (select count(*) from jsonb_array_elements(a.body->'annotations') x
          join jsonb_array_elements(i.decision->'annotations') y on x->'start'=y->'start'
            and x->'end'=y->'end' and x->'label'=y->'label') as matches
      from items i join private.quality_answers a on a.batch=p_batch and a.sample=i.sample and a.revision=1
      where i.manager is not null and i.decision is not null
    ), reviewers as (
      select r.id,count(*) as submitted,count(*) filter (where s.audited) as audited,
        count(*) filter (where s.audited and s.aligned and 2*s.matches=s.total) as passed,
        coalesce(sum(s.matches) filter (where s.audited and s.aligned),0) as matches,
        coalesce(sum(s.total) filter (where s.audited and s.aligned),0) as total,
        count(*) filter (where i.requested and exists(select from private.quality_actions h
          where h.batch=p_batch and h.sample=i.sample and h.action='request'
            and h.details->'reviewers' ? r.id::text)) as requests
      from items i cross join lateral unnest(i.reviewers) r(id)
      left join scores s on s.sample=i.sample and s.reviewer=r.id group by r.id
    )
    select jsonb_build_object('samples',count(*) filter (where not partial),'partial',count(*) filter (where partial),
      'reviewed',count(manager),'requested',count(*) filter (where requested),
      'disputed',count(*) filter (where disputed),'resolved',count(manager) filter (where disputed),
      'minutes',avg(extract(epoch from applied_at-ready_at)/60) filter (where manager is not null),
      'eligible',count(*) filter (where eligible),'sampled',count(*) filter (where eligible and audit),
      'approved',count(manager) filter (where eligible and audit and decision is not null),
      'different',(select count(distinct sample) from scores where not aligned or 2*matches<>total),
      'reviewers',coalesce((select jsonb_object_agg(r.id,to_jsonb(r)-'id') from reviewers r),'{}'))
    from items
  );
end $$;
