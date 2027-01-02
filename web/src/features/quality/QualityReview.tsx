import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Empty, Failure, Loading } from '@/components/layout/Feedback'
import { PageHeading } from '@/components/layout/PageHeading'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { supabase } from '@/lib/supabase/client'
import { formatSupabaseError } from '@/lib/supabase/errors'
import { useProject } from '../projects/useProject'
import { isAdmin } from '../projects/access'
import { useAssignmentMembers, useProjectMembers, useProjectLabels } from '../projects/queries'
import { Comparison } from '../calibration/Comparison'
import { report } from '../calibration/agreement'
import { sampleNumber, type Draft } from '../review/model'
import { refresh, useBatches, useQualityAccess, useReport, useQueue, useDetail, usePreviews, type Preview, type Item, type Batch } from './api'
import { AgreementDashboard, AuditDashboard } from './Dashboard'

export function QualityReview({ userId }: { userId: string }) {
  const [params, set] = useSearchParams()
  const batches = useBatches(useProject().id)
  if (batches.isPending) return <Loading />
  if (batches.error) return <Failure error={batches.error} retry={batches.refetch} />
  const dataset = params.get('dataset')
  const list = batches.data.filter(b => !dataset || b.dataset_id === dataset)
  const batch = list.find(b => b.id === params.get('batch')) ?? list[0]
  const view = params.get('view') || 'queue'
  return <>
    <PageHeading title="Quality Review" />
    <div className="flex flex-wrap gap-3">
      <select aria-label="Quality dataset" value={dataset ?? ''} onChange={e => set({ view, dataset: e.target.value })}>
        <option value="">All datasets</option>
        {[...new Map(batches.data.map(b => [b.dataset_id,b.dataset]))].map(([id,name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      {!!batch && <select aria-label="Quality batch" value={batch.id} onChange={e => set({ view, dataset: dataset || '', batch: e.target.value })}>
        {list.map(b => <option key={b.id} value={b.id}>{b.dataset} · {b.name} ({b.pending} pending{b.uncovered ? ', ' + b.uncovered + ' without a manager' : ''})</option>)}
      </select>}
    </div>
    {!batch ? <Empty title="No quality batches">No batches available for this selection and permission.</Empty> : <>
      <div className="segmented">
        {['Queue','Agreement','Audit'].map(v => <button key={v} aria-pressed={view===v.toLowerCase()}
          onClick={() => set({ view: v.toLowerCase(), batch: batch.id, dataset: dataset || '' })}>{v}</button>)}
      </div>
      {!!batch.orphaned.length && <Reassign batch={batch} />}
      {!!batch.needs_admin && <p role="alert">{batch.needs_admin} partial {batch.needs_admin === 1 ? 'submission needs' : 'submissions need'} an independent project admin.
        An admin who submitted an answer cannot approve it. Assign another admin in Settings.</p>}
      {!!batch.uncovered && <MissingManager key={'manager-'+batch.id} batch={batch} />}
      {view==='audit' ? <AuditDashboard batch={batch} /> : view==='agreement'
        ? <Agreement key={batch.id} batch={batch} batches={list} />
        : <Queue key={batch.id} batch={batch} userId={userId} />}
    </>}
  </>
}

function MissingManager({ batch }: { batch: Batch }) {
  const project = useProject()
  const admin = isAdmin(project.role)
  const restricted = batch.config.managers.length > 0
  const members = useAssignmentMembers(project.id, admin && restricted)
  const access = useQualityAccess(project.id)
  const client = useQueryClient()
  const add = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.rpc('add_quality_manager', { p_batch: batch.id, p_manager: id })
      if (error) throw error
    },
    onSuccess: () => refresh(client),
  })
  return <section className="panel padded space-y-2">
    <p role="alert">{batch.uncovered} {batch.uncovered === 1 ? 'sample needs' : 'samples need'} an independent manager.
      These samples stay out of QC Ready until approved.</p>
    {!admin ? <p>Ask a project admin to assign another manager.</p> : <>
      <p>Grant another reviewer manager access in Settings if needed.
        {restricted && ' Add an independent manager to this batch to allow review.'}</p>
      {restricted && members.data?.filter(m => !batch.config.managers.includes(m.user_id)
        && (isAdmin(m.role) || access.data?.includes(m.user_id))).map(m => {
        const name = project.names.get(m.user_id) ?? m.email ?? m.user_id
        return <Button key={m.user_id} variant="outline" disabled={add.isPending} onClick={() => {
          if (window.confirm('Give ' + name + ' manager access to the entire batch “' + batch.name + '”?')) add.mutate(m.user_id)
        }}>Add {name} to batch</Button>
      })}
      {add.error && <p role="alert">{formatSupabaseError(add.error)}</p>}
    </>}
  </section>
}

function Reassign({ batch }: { batch: Batch }) {
  const project=useProject()
  const members=useProjectMembers(project.id,isAdmin(project.role))
  const client=useQueryClient()
  const move=useMutation({
    mutationFn: async ({ task, to }: { task: Batch['orphaned'][number]; to?: string }) => {
      const { error }=await supabase.rpc('reassign_quality',{ p_batch:batch.id,p_sample:task.sample,
        p_version:task.version,p_from:task.reviewer,p_to:to })
      if (error) throw error
    },
    onSuccess:()=>refresh(client),
  })
  return <details className="panel padded">
    <summary>Unavailable reviewers · {batch.orphaned.length} affected tasks</summary>
    <p>Reassign unsubmitted work within the original pool. If no one qualifies, restore the original reviewer.
      For missing revisions, return the original submission to manager review.</p>
    {batch.orphaned.slice(0,50).map(task=><div key={task.sample+task.reviewer} className="flex flex-wrap gap-2 items-center">
      {sampleNumber(task.index)} · {project.names.get(task.reviewer) ?? task.reviewer.slice(0,8)}
      {task.revision ? <Button disabled={move.isPending} onClick={()=>{
        if (window.confirm('Return this submission for manager review?')) move.mutate({task})
      }}>Return to queue</Button> : members.data?.filter(m=>m.role!=='viewer' && !task.reviewers.includes(m.user_id)
        && (task.shared ? batch.config.eligible : batch.participants).includes(m.user_id)).map(m=>
        <Button key={m.user_id} size="sm" variant="outline" disabled={move.isPending} onClick={()=>{
          if (window.confirm('Reassign this task and clear the former reviewer’s private draft?'))
            move.mutate({task,to:m.user_id})
        }}>Assign to {project.names.get(m.user_id) ?? m.user_id.slice(0,8)}</Button>)}
    </div>)}
    {move.error && <p role="alert">{formatSupabaseError(move.error)}</p>}
  </details>
}

function Agreement({ batch, batches }: { batch: Batch; batches: Batch[] }) {
  const query = useReport(batch.id)
  if (query.error) return <Failure error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  return <AgreementDashboard batch={batch} items={query.data} batches={batches} />
}

type Status = Pick<Item, 'state'|'manager'|'audit'|'flagged'|'disputed'|'partial'>
const queues = {
  Pending: (q: Status) => q.state==='review' || q.state==='resubmitted',
  Disagreements: (q: Status) => q.disputed && q.state==='review',
  'Random audit': (q: Status) => q.audit && !q.partial && !q.disputed && q.state==='review',
  Flagged: (q: Status) => q.flagged && q.state==='review',
  'Changes requested': (q: Status) => q.state==='revision',
  Resubmitted: (q: Status) => q.state==='resubmitted',
  Resolved: (q: Status) => q.state==='applied' && !!q.manager,
}
function comparison(q: Preview, hidden: boolean, detail?: Item) {
  const ids = q.reviewers.map((id,i) => hidden ? 'Rater ' + (i+1) : id)
  const answers = Object.fromEntries(q.answers.map(a => [ids[q.reviewers.indexOf(a.reviewer)], {
    annotations: a.body.annotations, edited_text: a.body.text, version: a.revision,
  }]))
  return report([{
    sample_index: q.sample_index, language: q.language, text: q.source_text, original: q.original,
    answers, decision: detail?.decision?.annotations ?? null, decision_text: detail?.decision?.text ?? null,
    decision_version: detail?.version ?? 0, current_sample: detail?.current_sample ?? { text: q.source_text, annotations: q.original, version: q.source_version },
    applied_version: detail?.state==='applied' ? detail.applied_version : null, note: detail?.history.at(-1)?.details.note ?? null,
  }], ids).rows[0]
}
function Queue({ batch, userId }: { batch: Batch; userId: string }) {
  const query = useQueue(batch.id)
  const items = query.data ?? []
  const project = useProject()
  const labels = useProjectLabels(project.id)
  const [queue, choose] = useState<keyof typeof queues>('Pending')
  const [index, select] = useState<number>()
  const [hidden, hide] = useState(false)
  const [reviewer, filter] = useState('')
  const [label, setLabel] = useState('')
  const [requested, request] = useState<string[]>([])
  const [feedback, change] = useState('')
  const client = useQueryClient()
  const [issue, setIssue] = useState('')
  const [manager, setManager] = useState('')
  const [search, setSearch] = useState('')
  const canDecide = (item: Pick<Item, 'partial'|'reviewers'>) => !item.reviewers.includes(userId) &&
    (item.partial ? isAdmin(project.role) : !batch.config.managers.length || batch.config.managers.includes(userId))
  const candidates = items.filter(q => queues[queue](q) && (!reviewer || q.reviewers.includes(reviewer))
    && (!manager || q.manager===manager)
    && (!search || sampleNumber(q.sample_index).includes(search) || q.sample===search)
    && (!label || q.labels.includes(label)))
  // Only the issue filter needs cross-review comparisons beyond the visible rows.
  const previews = usePreviews(batch.id, candidates, !!issue)
  const scores = useMemo(() => new Map(previews.data?.pages.flatMap(page =>
    page.rows.map(x => [x.sample, comparison(x,false)] as const))), [previews.data])
  const filtered = issue ? candidates.filter(x => scores.get(x.sample)?.conflicts.includes(issue)) : candidates
  const pos = filtered.findIndex(q => q.sample_index===index)
  const detail = useDetail(batch.id, filtered[pos])
  const q = detail.data
  const decide = useMutation({
    mutationFn: async ({ action, body, note }: { action: string; body?: Draft; note: string }) => {
      const { error } = await supabase.rpc('decide_quality', {
        p_batch: batch.id, p_sample: q!.sample, p_version: q!.version, p_action: action,
        p_body: body && { text: body.text, annotations: body.annotations }, p_note: note,
        p_reviewers: action==='request' ? requested : [],
      })
      if (error) throw error
    },
    onSuccess: (_, { action }) => {
      if (action !== 'save') open(filtered.slice(pos+1).find(canDecide)?.sample_index)
      refresh(client)
    },
  })
  function open(i?: number) {
    decide.reset()
    select(i)
    request([])
    change('')
  }
  const name = (id: string) => project.names.get(id) ?? id.slice(0,8)
  const editable = !!q && queues.Pending(q) && canDecide(q)
  if (query.error) return <Failure error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  if (detail.error) return <Failure error={detail.error} retry={detail.refetch} />
  if (pos>=0 && !q) return <Loading />
  const row = q && comparison(q,hidden,q)
  if (q && row) return <>
    <label><input type="checkbox" checked={hidden} onChange={() => hide(!hidden)} /> Hide reviewer names</label>
    {q.answers.filter(a => a.flag).map(a => <p key={a.reviewer+a.revision}>Flag · {a.flag}</p>)}
    {q.partial && <p>The group was cancelled after {q.reviewers.length} of {batch.config.k} reviewers submitted.
      Only an independent project admin can approve this sample.</p>}
    {!q.partial && !editable && queues.Pending(q) && <p>An independent manager assigned to this batch must review this sample.</p>}
    {q.history.length>0 && <details><summary>Review history</summary>
      {q.history.map((h,i) => <p key={i}>{h.created_at} · {h.action} · {h.details.note}</p>)}</details>}
    <Comparison key={q.sample+q.version} quality partial={q.partial} row={row} rows={[row]} indices={filtered.map(x=>x.sample_index)} select={open} labels={labels.data ?? []}
      userId={userId} editable={editable} busy={decide.isPending} reset={decide.reset}
      error={decide.error ? formatSupabaseError(decide.error) : ''}
      resolve={(_,body,note) => decide.mutate({ action:'save', body, note })}
      accept={editable ? (_,body,note) => decide.mutate({ action:'approve', body, note }) : undefined}
      apply={editable ? item => decide.mutate({ action:'approve', body:q.decision!, note:item.note ?? '' }) : undefined} />
    {editable && !q.partial && <section className="panel padded space-y-3">
      <h3>Request changes</h3>
      {q.reviewers.map((id,i) => <label key={id} className="mr-4"><input type="checkbox" checked={requested.includes(id)}
        onChange={e => request(e.target.checked ? [...requested,id] : requested.filter(r => r!==id))} />
        {hidden ? 'Rater ' + (i+1) : name(id)}</label>)}
      <Textarea placeholder="Feedback for selected reviewers" value={feedback} onChange={e => change(e.target.value)} />
      <Button disabled={decide.isPending || !feedback.trim() || !requested.length}
        onClick={() => decide.mutate({ action:'request', note:feedback })}>Request changes</Button>
    </section>}
  </>
  return <>
    <div className="flex flex-wrap gap-2">{(Object.keys(queues) as (keyof typeof queues)[]).map(k =>
      <Button key={k} size="sm" variant={queue===k?'default':'outline'} onClick={() => { choose(k); setManager(''); setIssue('') }}>
        {k} ({items.filter(queues[k]).length})</Button>)}</div>
    <div className="flex gap-2 flex-wrap">
      <input className="rounded-md border px-3 text-sm" placeholder="Sample number or UUID" value={search}
        onChange={e=>setSearch(e.target.value.trim())} />
      <select aria-label="Issue" value={issue} onChange={e=>setIssue(e.target.value)}>
        <option value="">All issues</option>
        {['Missing / extra','Split / merge','Label','Boundary','Mixed','Different texts'].map(k=><option key={k}>{k}</option>)}
      </select>
      {queue==='Resolved' && <select aria-label="Manager" value={manager} onChange={e=>setManager(e.target.value)}>
        <option value="">All managers</option>
        {[...new Set(items.flatMap(q=>q.manager?[q.manager]:[]))].map(id=><option key={id} value={id}>{name(id)}</option>)}
      </select>}
      <select aria-label="Reviewer" value={reviewer} onChange={e => filter(e.target.value)}>
        <option value="">All reviewers</option>{batch.participants.map(id => <option key={id} value={id}>{name(id)}</option>)}</select>
      <select aria-label="Label" value={label} onChange={e => setLabel(e.target.value)}>
        <option value="">All labels</option>{labels.data?.map(l => <option key={l}>{l}</option>)}</select>
      <Button disabled={!filtered.length} onClick={() => open(filtered.find(canDecide)?.sample_index ?? filtered[0].sample_index)}>Review next</Button>
    </div>
    {previews.error && <Failure error={previews.error} retry={previews.refetch} />}
    {previews.isPending && <Loading />}
    {previews.isSuccess && !filtered.length && <p>No samples in this queue.</p>}
    <section className="divide-y">{filtered.map(x => {
      const score = scores.get(x.sample)
      if (!score) return null
      return <button key={x.sample} className="list-row w-full text-left" onClick={() => open(x.sample_index)}>
        <strong>{sampleNumber(x.sample_index)}</strong>
        <span>{x.partial ? 'Partial submission' : score.conflicts.join(' · ') || (x.flagged ? 'Flagged' : x.audit ? 'Audit' : 'Agreement')}</span>
        <span>{x.partial ? x.reviewers.length + ' / ' + batch.config.k + ' submitted'
          : score.agreement===null ? '—' : Math.round(score.agreement*100)+'%'}</span>
        <span>{x.reviewers.includes(userId) ? 'Your submission' : x.state}</span>
      </button>
    })}</section>
    {previews.hasNextPage && <Button variant="outline" disabled={previews.isFetching}
      onClick={() => void previews.fetchNextPage()}>Show more</Button>}
  </>
}
