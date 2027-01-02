import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { isAdmin } from '../projects/access'
import { useProject } from '../projects/useProject'
import { sampleNumber } from '../review/model'
import { useReport, useAudit, type Batch, type Item } from './api'
import { Failure, Loading } from '@/components/layout/Feedback'
import { analyze, type Intervals } from './metrics'

function fmt(n?: number|null) { return n==null ? '—' : n.toFixed(3) }
function Grid({ headers, rows }: { headers: string[]; rows: (string|number)[][] }) {
  return <Table><TableHeader><TableRow>{headers.map((h,i)=><TableHead key={i}>{h}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{rows.map((row,i)=><TableRow key={i}>{row.map((v,j)=><TableCell key={j}>{v}</TableCell>)}</TableRow>)}</TableBody></Table>
}

export function AuditDashboard({ batch }: { batch: Batch }) {
  const { names }=useProject()
  const query=useAudit(batch.id)
  if (query.error) return <Failure error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  const audit=query.data
  return <>
    <section className="panel padded">
      <h2>Quality audit</h2>
      <p>{audit.reviewed} manager decisions · {audit.samples} fully submitted samples · {audit.requested} returned for revision</p>
      {!!audit.partial && <p>{audit.partial} partially submitted samples from cancelled groups are excluded from agreement and random audit rates.</p>}
      <p>Disputes resolved {audit.resolved} / {audit.disputed} · Mean time to approval {audit.minutes==null ? '—' : audit.minutes.toFixed(1)+' min'}</p>
      <p>Random audit coverage {audit.sampled} / {audit.eligible} eligible samples ·
        {' '}{audit.approved} audits approved · {audit.different} decisions differ from at least one original submission</p>
      <p>Pass rates compare initial answers with final decisions on random audits only. Flags and disputes are excluded.</p>
    </section>
    <Grid headers={['Reviewer','Submitted¹','Audited','Passed','Corrected','Pass rate','Revision requests','F1 vs decision']}
      rows={batch.participants.map(id=>{
        const {submitted=0,audited=0,passed=0,requests=0,matches=0,total=0}=audit.reviewers[id] ?? {}
        return [names.get(id) ?? id.slice(0,8),submitted,audited,passed,audited-passed,
          audited ? fmt(passed/audited) : '—',requests,total ? fmt(2*matches/total) : '—']
      })} />
    <p>¹ Counts submitted answers, including those retained after cancellation. Decision F1 excludes different texts.</p>
  </>
}

const titles = {
  strict:'Strict micro F1', macro:'Macro F1 by label', boundary:'Boundary F1', relaxed:'Relaxed F1 @ 0.5',
  alpha:'BIO Krippendorff α', verification:'Verification α', multiclass:'Multiclass verification α', fleiss:'BIO Fleiss κ',
  correction:'Correction F1', exact:'Exact sample agreement', value:'Label + value F1', pairMean:'Mean pair F1', pairSD:'Pair F1 SD',
}
type Metric = 'strict'|'boundary'|'correction'|'cohen'|'verification'

function Trend({ batch, mode }: { batch: Batch; mode: string }) {
  const query=useReport(batch.id)
  const score=useMemo(()=>analyze((query.data ?? []).filter(q=>q.mode===mode),batch.config.eligible),[query.data,batch,mode])
  return <p>{batch.name} · {batch.config.guideline || 'No guideline version'} · {mode} · {score.counts.samples} samples ·
    Strict {fmt(score.metrics.strict)} · Verification α {fmt(score.metrics.verification)} · Corrections {fmt(score.metrics.correction)}</p>
}

export function AgreementDashboard({ batch, items, batches }: { batch: Batch; items: Item[]; batches: Batch[] }) {
  const project=useProject()
  const name=(id:string)=>project.names.get(id) ?? id.slice(0,8)
  const [members,set]=useState(batch.config.eligible)
  const [mode,select]=useState(batch.config.mode==='Blind'?'Blind':'Assisted')
  const [language,languageFilter]=useState('')
  const [label,labelFilter]=useState('')
  const [metric,choose]=useState<Metric>('strict')
  const [sort,order]=useState<'label'|'support'|'strict'|'relaxed'|'correction'>('label')
  const [trends,show]=useState(false)
  const [iterations,run]=useState(0)
  const [stratified,stratify]=useState(false)
  const shared=items.filter(q=>q.mode!=='Single')
  const selected=useMemo(()=>items.filter(q=>q.mode===mode && (!language || q.language===language)
    && (!label || q.original.some(t=>t.label===label) ||
      q.answers.some(a=>a.revision===1 && members.includes(a.reviewer) && a.body.annotations.some(t=>t.label===label)))),
    [items,mode,language,label,members])
  const report=useMemo(()=>analyze(selected,members),[selected,members])
  const [ci,setCi]=useState<{ report:typeof report; iterations:number; stratified:boolean; data:Intervals }>()
  const intervals=ci?.report===report && ci.iterations===iterations && ci.stratified===stratified ? ci.data : undefined
  const [failed,fail]=useState(false)
  useEffect(()=>{
    if (!iterations || !report.units.length) return
    const worker=new Worker(new URL('./intervals.worker.ts',import.meta.url),{type:'module'})
    worker.onmessage=({data})=>setCi({ report,iterations,stratified,data })
    worker.onerror=()=>fail(true)
    worker.postMessage({ units:report.units,iterations,seed:batch.config.seed,stratified })
    return ()=>worker.terminate()
  },[report,iterations,batch.config.seed,stratified])
  const { counts,metrics }=report
  const labels=[...new Set(shared.flatMap(q=>[...q.original,...q.answers.filter(a=>a.revision===1).flatMap(a=>a.body.annotations)].map(t=>t.label)))].sort()
  const admin=isAdmin(project.role)
  async function download() {
    const { archive }=await import('./research')
    const bytes=archive(batch,selected,members,report,intervals ?? {},{ mode,language,label,iterations,stratified })
    const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'application/zip'}))
    const link=document.createElement('a')
    link.href=url
    link.download='agreement-'+batch.id+'-'+mode+'.zip'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),30000)
  }
  return <>
    <section className="panel padded space-y-3">
      <h2>Independent submissions · {shared.length} / {batch.config.shared} shared samples ready</h2>
      <div className="flex gap-3 flex-wrap">
        <select aria-label="Annotation mode" value={mode} onChange={e=>select(e.target.value)}><option>Assisted</option><option>Blind</option></select>
        <select aria-label="Language" value={language} onChange={e=>languageFilter(e.target.value)}>
          <option value="">All languages</option>{[...new Set(shared.map(q=>q.language))].map(l=><option key={l}>{l}</option>)}</select>
        <select aria-label="Samples containing label" value={label} onChange={e=>labelFilter(e.target.value)}>
          <option value="">All samples</option>{labels.map(l=><option key={l} value={l}>Contains {l}</option>)}</select>
      </div>
      <div className="flex flex-wrap gap-3 items-center">{batch.config.eligible.map(id=><label key={id}>
        <input type="checkbox" checked={members.includes(id)} onChange={e=>set(e.target.checked ? [...members,id] : members.filter(m=>m!==id))} /> {name(id)}
      </label>)}
        <Button variant="outline" size="sm" onClick={()=>set(batch.config.eligible)}>Reset participants</Button>
      </div>
      <p>{counts.samples} samples included · {counts.excluded} excluded for insufficient ratings · {counts.comparablePairs} comparable pairs ·
        {' '}{counts.differentTextPairs} different-text pairs · {counts.changedText} edited texts</p>
      <p>{counts.entityMentions} paired mentions · {counts.editEvents} edits · {counts.verificationUnits} verification units ·
        {' '}{counts.tokens} tokens (O fraction {fmt(counts.outside)}) · {counts.unaligned} samples skipped for token alignment</p>
    </section>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {(Object.keys(titles) as (keyof typeof titles)[]).map(k=>{
        const range=intervals?.[k]
        return <article className="panel padded" key={k}><p>{titles[k]}</p>
          <strong className="text-2xl tabular-nums">{fmt(metrics[k])}</strong>
          {range && <p className="text-sm">95% CI {fmt(range.low)} – {fmt(range.high)} · {range.valid} valid</p>}</article>
      })}
    </div>
    <details><summary>Scoring and exclusions</summary>
      <p>Only first submissions count. Strict F1 pools matching boundaries and labels across unordered reviewer pairs.
        Boundary ignores labels. Relaxed matching uses one-to-one span IoU ≥ 0.5. Empty pairs add no mentions.
        Exact sample agreement includes empty answers and requires identical text. Different texts contribute only to value F1 and exact agreement.</p>
      <p>Token reliability uses Unicode letter, mark and number runs and non-space symbols in BIO format, including O.
        Fleiss κ requires constant panel size. Verification compares keep/change and edit categories per original entity on unedited assisted texts.
        Corrections match exact before/after regions. A dash indicates insufficient observations or variation.</p>
    </details>
    <div className="flex gap-3 flex-wrap items-center">
      <select aria-label="Bootstrap iterations" value={iterations} onChange={e=>{ fail(false); run(Number(e.target.value)) }}>
        <option value={0}>No bootstrap</option><option value={1000}>95% CI · 1,000 draws</option><option value={5000}>95% CI · 5,000 draws</option></select>
      <label><input type="checkbox" checked={stratified} onChange={e=>stratify(e.target.checked)} /> Within strata</label>
      {iterations>0 && !!counts.samples && !intervals && <p role="status">{failed?'Bootstrap failed':'Computing intervals…'}</p>}
      {admin && <Button disabled={!counts.samples || (iterations>0 && !intervals)} onClick={download}>Export research ZIP</Button>}
    </div>
    {admin && <p>Includes source text and pseudonymous answers. For offline Gamma run <code>uv run scripts/quality_gamma.py agreement.zip</code> with the downloaded file.</p>}

    <section className="panel padded space-y-3">
      <h2>Pairwise agreement</h2>
      <select aria-label="Pair metric" value={metric} onChange={e=>choose(e.target.value as Metric)}>
        <option value="strict">Strict F1</option><option value="boundary">Boundary F1</option>
        <option value="correction">Correction F1</option><option value="cohen">BIO Cohen κ</option>
        <option value="verification">Verification α</option></select>
      <Table><TableHeader><TableRow><TableHead>Reviewer</TableHead>{members.map(m=><TableHead key={m}>{name(m)}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{members.map(a=><TableRow key={a}><TableCell>{name(a)}</TableCell>
          {members.map(b=>{
            const pair=report.pairwise.find(p=>p.id===[a,b].sort().join(':'))
            const value=pair?.[metric]
            return <TableCell key={b} style={{ backgroundColor:'rgba(13,148,136,'+Math.max(0,(value ?? 0)*.28)+')' }}>
              {pair ? <button className="underline" onClick={()=>set([a,b])}>{fmt(value)} ({pair.count})</button> : '—'}</TableCell>
          })}
        </TableRow>)}</TableBody>
      </Table>
      <p>Select a cell to inspect a pair. Counts include different texts.</p>
    </section>
    <section className="panel padded space-y-3">
      <h2>Agreement by label</h2>
      <select aria-label="Sort labels" value={sort} onChange={e=>order(e.target.value as typeof sort)}>
        {['label','support','strict','relaxed','correction'].map(k=><option key={k}>{k}</option>)}</select>
      <Grid headers={['Label','Paired mentions','Strict F1','Relaxed F1','Correction F1']}
        rows={[...report.perLabel].sort((a,b)=>sort==='label'?a.label.localeCompare(b.label):(a[sort]??Infinity)-(b[sort]??Infinity))
          .map(l=>[l.label,l.support,fmt(l.strict),fmt(l.relaxed),fmt(l.correction)])} />
    </section>
    <div className="grid gap-4 md:grid-cols-2">
      <section className="panel padded"><h2>Disagreements</h2>
        {Object.entries(report.issues).map(([k,n])=><p key={k}>{k} · {n}</p>)}
        <h3>Confused labels · same span</h3>
        {Object.entries(report.confusion).map(([k,n])=><p key={k}>{k} · {n}</p>)}
      </section>
      <section className="panel padded"><h2>Correction F1 by operation</h2>
        {Object.entries(report.corrections).map(([k,n])=><p key={k}>{k} · {fmt(n)}</p>)}</section>
    </div>
    <details><summary>Disputed samples · lowest strict agreement first</summary>
      {report.units.filter(u=>!u.exact).map(u=>({ ...u,f1:u.stats.total ? 2*u.stats.strict/u.stats.total : null }))
        .sort((a,b)=>(a.f1??-1)-(b.f1??-1)).map(u=><p key={u.index}>{sampleNumber(u.index)} · {fmt(u.f1)} · {u.issues.join(', ')}</p>)}
    </details>
    <details onToggle={e=>show(e.currentTarget.open)}><summary>Batch trends · all eligible reviewers, {mode}</summary>
      {trends && batches.filter(b=>b.dataset_id===batch.dataset_id).map(b=><Trend key={b.id} batch={b} mode={mode} />)}
    </details>
  </>
}
