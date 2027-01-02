begin;
do $$
declare
  admin_id uuid:=gen_random_uuid(); a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid();
  manager_id uuid:=gen_random_uuid(); project uuid; run public.import_runs; ids uuid[];
  cfg jsonb; plan jsonb; batch uuid; aa uuid; ab uuid; am uuid; result jsonb;
  draft jsonb:='{"text":"An","annotations":[]}';
  edited jsonb:='{"text":"Anna","annotations":[]}';
  checked_time text;
begin
  insert into auth.users(id) values(admin_id),(a),(b),(manager_id);
  project:=private.bootstrap_project(admin_id,'QC');
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  set local role authenticated;
  perform set_project_member(project,a,'reviewer');
  perform set_project_member(project,b,'reviewer');
  perform set_project_member(project,manager_id,'reviewer');
  perform quality_access(project,manager_id,true);
  run:=begin_dataset_import(project,'Test',repeat('a',64),3);
  perform import_sample_batch(run.id,run.file_sha256,0,'[
    {"source_text":"An","language":"vi","privacy_mask":[{"label":"NAME","value":"An","start":0,"end":2}]},
    {"source_text":"An","language":"vi","privacy_mask":[]},{"source_text":"An","language":"vi","privacy_mask":[]}]');
  select array_agg(id order by sample_index) into ids from samples where dataset_id=run.dataset_id;
  cfg:=jsonb_build_object('eligible',array[a,b],'k',2,'managers','[]'::jsonb,'audit',true,'cross',true,'mode','Mixed','shared',2);
  plan:=jsonb_build_array(
    jsonb_build_object('id',ids[1],'reviewers',array[a,b],'mode','Blind','version',1,'stratum','x','probability',0.66,'audit',false),
    jsonb_build_object('id',ids[2],'reviewers',array[a,b],'mode','Assisted','version',1,'stratum','x','probability',0.66,'audit',false),
    jsonb_build_object('id',ids[3],'reviewers',array[manager_id],'mode','Single','version',1,'stratum','x','probability',0.66,'audit',true));
  begin
    perform create_quality_batch(run.dataset_id,'invalid',cfg,jsonb_set(plan,'{0,reviewers,0}',to_jsonb(manager_id)));
    raise exception 'included excluded participant';
  exception when raise_exception then assert sqlerrm like 'Check cross%'; end;
  batch:=create_quality_batch(run.dataset_id,'batch',cfg,plan);
  select id into aa from list_assignments(project) where quality and assignee=a;
  begin
    perform delete_assignment(aa);
    raise exception 'removed one member from shared tasks';
  exception when raise_exception then assert sqlerrm like 'Quality assignments%'; end;
  perform delete_assignment(batch,true);
  assert not exists(select from list_assignments(project));
  assert jsonb_array_length(quality_batches(project))=0;
  batch:=create_quality_batch(run.dataset_id,'batch',cfg,plan);
  select id into aa from list_assignments(project) where quality and assignee=a;
  select id into ab from list_assignments(project) where quality and assignee=b;
  select id into am from list_assignments(project) where quality and assignee=manager_id;
  assert aa is not null and ab is not null and am is not null;
  perform set_project_member(project,a,'viewer');
  assert jsonb_array_length(quality_batches(project)->0->'orphaned')=2;
  begin
    perform reassign_quality(batch,ids[1],1,a,manager_id);
    raise exception 'assigned an excluded user';
  exception when raise_exception then assert sqlerrm like 'Choose another eligible%'; end;
  perform set_project_member(project,a,'reviewer');
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert not exists(select from samples where id=ids[1]);
  assert not exists(select from list_samples(run.dataset_id));
  assert not exists(select from search_id_samples(run.dataset_id,ids,'{}'));
  assert not exists(select from label_values(run.dataset_id,'NAME'));
  assert open_sample(run.dataset_id) is null;
  assert quality_tasks(aa)->0->'source'->'annotations'='[]'::jsonb;
  assert quality_task_page(aa,-1,'pending','#00001')->'rows' = jsonb_build_array(quality_tasks(aa)->0);
  assert quality_task_page(aa,0,'pending','An')->'rows' = jsonb_build_array(quality_tasks(aa)->1);
  assert quality_task_page(aa,-1,'checked','')->'rows'='[]'::jsonb;
  begin
    perform quality_task_page(ab,-1,'pending','');
    raise exception 'read peer page';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  begin
    perform quality_previews(batch,ids);
    raise exception 'read peer previews';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  begin
    perform quality_audit(batch);
    raise exception 'read audit';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  begin
    perform quality_tasks(ab);
    raise exception 'read peer';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  begin
    perform quality_report(batch);
    raise exception 'viewed report';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform submit_quality_task(aa,ids[1],0,draft,null,true);
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  assert (select checked=0 and not unstarted from list_assignments(project) where id=aa);
  begin
    perform delete_assignment(batch,true);
    raise exception 'discarded a private draft';
  exception when raise_exception then assert sqlerrm like 'Cannot delete%'; end;
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert quality_tasks(aa)->0->'draft'=draft;
  perform submit_quality_task(aa,ids[2],0,draft);
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  begin
    perform cancel_assignment(batch,true);
    raise exception 'discarded a private draft on cancellation';
  exception when raise_exception then assert sqlerrm like 'Submit saved drafts%'; end;
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert quality_tasks(aa)->0->'draft'=draft;
  perform submit_quality_task(aa,ids[1],0,draft);
  checked_time:=quality_tasks(aa)->0->>'checked_at';
  assert (quality_tasks(aa)->0->>'can_edit')::boolean is true;
  perform submit_quality_task(aa,ids[1],1,edited,p_edit=>true);
  assert quality_tasks(aa)->0->>'checked_at'=checked_time;
  assert quality_tasks(aa)->0->'draft'=edited;
  assert (select checked=2 from list_assignments(project) where id=aa);
  begin
    perform submit_quality_task(aa,ids[1],1,draft,p_edit=>true);
    raise exception 'replaced initial';
  exception when raise_exception then assert sqlerrm='stale_version'; end;
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert quality_report(batch)='[]'::jsonb;
  perform submit_quality_task(am,ids[3],0,draft,'Review this');
  begin
    perform decide_quality(batch,ids[3],2,'approve',draft);
    raise exception 'self approval';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform set_config('request.jwt.claim.sub',b::text,true);
  assert quality_tasks(ab)->0->>'draft' is null;
  begin
    perform submit_quality_task(aa,ids[1],2,draft,p_edit=>true);
    raise exception 'edited another reviewer';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform submit_quality_task(ab,ids[1],0,draft);
  perform submit_quality_task(ab,ids[2],0,draft);
  assert exists(select from samples where id=ids[2] and review_status='completed');
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  result:=quality_report(batch);
  assert result->0->>'state'='review' and result->0->>'disputed'='true';
  perform decide_quality(batch,ids[1],4,'save',draft);
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform submit_quality_task(aa,ids[1],2,draft,p_edit=>true);
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  result:=quality_report(batch);
  assert result->0->>'state'='review' and result->0->>'disputed'='false';
  assert result->0->>'decision' is null;
  begin
    perform decide_quality(batch,ids[1],5,'approve',draft);
    raise exception 'approved before seeing the edit';
  exception when raise_exception then assert sqlerrm='stale_version'; end;
  perform decide_quality(batch,ids[1],6,'request',null,'Please check',array[a]);
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert quality_tasks(aa)->0->>'feedback'='Please check';
  begin
    perform submit_quality_task(aa,ids[1],3,edited,p_edit=>true);
    raise exception 'bypassed request for changes';
  exception when raise_exception then assert sqlerrm='stale_version'; end;
  perform submit_quality_task(aa,ids[1],3,draft);
  perform submit_quality_task(aa,ids[1],4,edited,p_edit=>true);
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert quality_report(batch)->0->>'state'='resubmitted';
  begin
    perform decide_quality(batch,ids[1],3,'approve',draft);
    raise exception 'stale approval';
  exception when raise_exception then assert sqlerrm='stale_version'; end;
  perform decide_quality(batch,ids[1],9,'approve',draft);
  assert jsonb_array_length(quality_report(batch)->0->'answers')=6;
  assert jsonb_array_length(quality_report(batch,-1,'agreement'))=2;
  assert jsonb_array_length(quality_report(batch,-1,'queue'))=2;
  assert jsonb_array_length(quality_report(batch,-1,'all'))=3;
  assert quality_report(batch,0,'detail')->0=quality_report(batch)->0;
  assert jsonb_array_length(quality_report(batch,-1,'index'))=2;
  assert not (quality_report(batch,-1,'index')->0 ?| array['source_text','original','history','answers']);
  assert jsonb_array_length(quality_report(batch,-1,'metrics')->0->'answers')=2;
  assert jsonb_array_length(quality_previews(batch,ids)->0->'answers')=2;
  -- The edit before the request cleared the dispute, even though a manager approved it.
  assert quality_audit(batch) @> '{"samples":3,"requested":1,"reviewed":1,"resolved":0}'::jsonb;
  assert exists(select from samples where id=ids[1] and approved_by=manager_id);
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert (quality_tasks(aa)->0->>'can_edit')::boolean is false;
  begin
    perform submit_quality_task(aa,ids[1],5,edited,p_edit=>true);
    raise exception 'changed an approved submission';
  exception when raise_exception then assert sqlerrm='sample_approved'; end;
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  assert (create_export_batch(run.dataset_id,'qc_ready')).sample_count=2;
  -- A disagreement after automatic application needs a manager again.
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert (quality_tasks(aa)->1->>'can_edit')::boolean is true;
  perform submit_quality_task(aa,ids[2],1,edited,p_edit=>true);
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  assert (create_export_batch(run.dataset_id,'qc_ready')).sample_count=1;
  result:=quality_report(batch)->1;
  assert result->>'state'='review' and result->>'disputed'='true';
  assert result->'current_sample'->>'version'='2' and result->>'source_version'='1';
  perform decide_quality(batch,ids[2],(result->>'version')::integer,'approve',edited);
  assert quality_audit(batch) @> '{"reviewed":2,"resolved":1,"different":1}'::jsonb;
  assert quality_audit(batch)->'reviewers'->(a::text) @> '{"submitted":2,"requests":1}'::jsonb;
  assert exists(select from samples where id=ids[2] and text='Anna' and version=3 and approved_by=admin_id);
  perform quality_access(project,manager_id,false);
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert quality_batches(project)='[]'::jsonb;
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  perform delete_dataset(run.dataset_id);
  run:=begin_dataset_import(project,'Recovery',repeat('b',64),2);
  perform import_sample_batch(run.id,run.file_sha256,0,'[
    {"source_text":"An","language":"vi","privacy_mask":[]},{"source_text":"An","language":"vi","privacy_mask":[]}]');
  select array_agg(id order by sample_index) into ids from samples where dataset_id=run.dataset_id;
  cfg:=cfg||jsonb_build_object('eligible',array[a,b,manager_id],'shared',1);
  plan:=jsonb_build_array(jsonb_set(plan->0,'{id}',to_jsonb(ids[1])),jsonb_set(plan->2,'{id}',to_jsonb(ids[2])));
  batch:=create_quality_batch(run.dataset_id,'recovery',cfg,plan);
  perform set_project_member(project,a,'viewer');
  perform reassign_quality(batch,ids[1],1,a,manager_id);
  select id into am from list_assignments(project) where assignee=manager_id;
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert jsonb_array_length(quality_tasks(am))=2;
  assert quality_tasks(am)->0->>'draft' is null;
  perform submit_quality_task(am,ids[1],0,draft);
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  begin
    perform cancel_assignment(am);
    raise exception 'cancelled one quality assignment';
  exception when raise_exception then assert sqlerrm like 'Quality assignments%'; end;
  select id into ab from list_assignments(project) where assignee=b;
  perform set_config('request.jwt.claim.sub',b::text,true);
  perform submit_quality_task(ab,ids[1],0,draft);
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  perform cancel_assignment(batch,true);
  assert (select checked=1 and released=1 and cancelled_at is not null from list_assignments(project) where id=am);
  assert jsonb_array_length(quality_report(batch,-1,'all')->0->'answers')=2;
  assert create_assignment(run.dataset_id,'Released',b,p_sample_ids=>ids[2:2]) is not null;
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert jsonb_array_length(quality_tasks(am))=1;
  begin
    perform submit_quality_task(am,ids[1],1,edited,p_edit=>true);
    raise exception 'changed a cancelled submission';
  exception when raise_exception then assert sqlerrm='Assignment cancelled.'; end;
end $$;
rollback;
