begin;
do $$
declare
  owner_id uuid:=gen_random_uuid(); a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid();
  manager_id uuid:=gen_random_uuid(); admin_id uuid:=gen_random_uuid();
  project uuid; run public.import_runs; ids uuid[]; batch uuid; aa uuid; ab uuid; ao uuid;
  answer jsonb:='{"text":"Test","annotations":[]}';
  correction jsonb:='{"text":"Corrected","annotations":[]}';
  result jsonb;
begin
  insert into auth.users(id) values(owner_id),(a),(b),(manager_id),(admin_id);
  project:=private.bootstrap_project(owner_id,'Partial');
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  set local role authenticated;
  perform set_project_member(project,a,'reviewer');
  perform set_project_member(project,b,'reviewer');
  perform set_project_member(project,manager_id,'reviewer');
  perform quality_access(project,manager_id,true);
  run:=begin_dataset_import(project,'Tasks',repeat('c',64),4);
  perform import_sample_batch(run.id,run.file_sha256,0,
    (select jsonb_agg('{"source_text":"Test","language":"en","privacy_mask":[]}'::jsonb) from generate_series(1,4)));
  select array_agg(id order by sample_index) into ids from samples where dataset_id=run.dataset_id;
  batch:=create_quality_batch(run.dataset_id,'Shared',
    jsonb_build_object('eligible',array[a,b,owner_id],'k',3,'managers',array[manager_id],
      'audit',true,'cross',true,'mode','Assisted','shared',4),
    (select jsonb_agg(jsonb_build_object('id',id,'version',1,'mode','Assisted','audit',sample_index=0,
      'reviewers',array[a,b,owner_id],'probability',1,'stratum','x')) from samples where dataset_id=run.dataset_id));
  select id into aa from list_assignments(project) where assignee=a;
  select id into ab from list_assignments(project) where assignee=b;
  select id into ao from list_assignments(project) where assignee=owner_id;
  perform submit_quality_task(ao,ids[2],0,answer);
  perform submit_quality_task(ao,ids[3],0,answer);
  perform set_config('request.jwt.claim.sub',b::text,true);
  perform submit_quality_task(ab,ids[3],0,answer);
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform submit_quality_task(aa,ids[1],0,answer);
  perform submit_quality_task(aa,ids[1],1,correction,p_edit=>true);
  perform submit_quality_task(aa,ids[2],0,correction);
  perform submit_quality_task(aa,ids[3],0,answer);
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  perform cancel_assignment(batch,true);
  assert (select sum(checked)=6 and sum(released)=6 from list_assignments(project));
  assert (select array_agg(id order by sample_index) from list_samples(run.dataset_id))=ids[3:4];
  assert create_assignment(run.dataset_id,'Released',b,'pending',p_sample_ids=>ids[4:4]) is not null;
  assert (create_export_batch(run.dataset_id,'qc_ready')).sample_count=1;
  assert quality_batches(project)->0 @> '{"pending":1,"needs_admin":1,"uncovered":0}'::jsonb;
  result:=quality_report(batch,-1,'index');
  assert jsonb_array_length(result)=2 and result->0 @> '{"partial":true,"state":"review","version":4}'::jsonb;
  assert result->0->'reviewers'=jsonb_build_array(a);
  assert result->1->'reviewers'=jsonb_build_array(a,owner_id);
  result:=quality_report(batch,0,'detail')->0;
  assert jsonb_array_length(result->'answers')=2 and result->'history'->0->>'action'='cancel_group';
  assert quality_previews(batch,ids)->0->'answers'->0->'body'=correction;
  assert jsonb_array_length(quality_report(batch,-1,'metrics'))=1;
  assert jsonb_array_length(quality_report(batch,-1,'agreement'))=1;
  assert quality_audit(batch) @> '{"samples":1,"partial":2,"sampled":0}'::jsonb;
  assert quality_audit(batch)->'reviewers'->(b::text)->>'submitted'='1';
  assert quality_audit(batch)->'reviewers'->(a::text)->>'submitted'='3';
  begin
    perform decide_quality(batch,ids[2],4,'approve',answer);
    raise exception 'approved own submission';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert quality_task_page(aa,-1,'checked','')->'rows'->0->>'can_edit'='false';
  begin
    perform submit_quality_task(aa,ids[1],2,answer,p_edit=>true);
    raise exception 'changed an answer under admin review';
  exception when raise_exception then assert sqlerrm='Assignment cancelled.'; end;
  perform set_config('request.jwt.claim.sub',b::text,true);
  begin
    perform submit_quality_task(ab,ids[1],0,answer);
    raise exception 'submitted after cancellation';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform set_config('request.jwt.claim.sub',manager_id::text,true);
  assert quality_batches(project)->0->>'pending'='0';
  begin
    perform decide_quality(batch,ids[1],4,'approve',answer);
    raise exception 'non-admin approved partial submission';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  begin
    perform decide_quality(batch,ids[1],4,'request',null,'Retry',array[a]);
    raise exception 'reopened a cancelled task';
  exception when raise_exception then assert sqlerrm='not_allowed'; end;
  perform decide_quality(batch,ids[1],4,'save',correction);
  perform decide_quality(batch,ids[1],5,'approve',correction);
  assert exists(select from samples where id=ids[1] and text='Corrected' and completed_by=a and approved_by=owner_id);
  perform set_project_member(project,admin_id,'admin');
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  assert quality_batches(project)->0 @> '{"pending":1,"needs_admin":0}'::jsonb;
  perform decide_quality(batch,ids[2],4,'approve',answer);
  assert (create_export_batch(run.dataset_id,'qc_ready')).sample_count=3;
  assert jsonb_array_length(quality_report(batch,-1,'metrics'))=1;
end $$;
rollback;
