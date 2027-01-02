import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Ban, ChevronRight, Plus, Trash2 } from 'lucide-react'
import { Empty, Failure, Loading } from '@/components/layout/Feedback'
import { PageHeading } from '@/components/layout/PageHeading'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase/client'
import { formatSupabaseError } from '@/lib/supabase/errors'
import { isAdmin, projectPath } from '../projects/access'
import { useAssignments } from './queries'
import { useAssignmentMembers } from '../projects/queries'
import { useProject } from '../projects/useProject'
import { QualityTasks } from '../quality/QualityTasks'
import { refresh } from '../quality/api'
import { SampleList } from '../review/Review'
import { formatCount, percent } from '../statistics/model'
import { AssignmentForm } from './AssignmentForm'

export function Assignments({ userId }: { userId: string }) {
  const project = useProject()
  const admin = isAdmin(project.role)
  const [params, setParams] = useSearchParams()
  const [mine, setMine] = useState(false)
  const id = params.get('assignment')
  const assignments = useAssignments(!id)
  const client = useQueryClient()
  const closeAssignment = useMutation({
    mutationFn: async ({ target, group, cancel }: { target: string; group: boolean; cancel: boolean }) => {
      const { error } = await supabase.rpc(cancel ? 'cancel_assignment' : 'delete_assignment', { p_id: target, p_group: group })
      if (error) throw error
    },
    onSuccess: (_, { target, cancel }) => {
      if (id === target && !cancel) open()
      refresh(client)
    },
    onError: () => { void assignments.refetch() },
  })
  const activity = (dataset: string, scope: string) => <Link className="inline-block text-link underline"
    to={projectPath(project.id, 'statistics') + '?dataset=' + dataset + '&activity=' + scope}>Daily activity</Link>
  const team = useAssignmentMembers(project.id, admin)
  function open(next?: string, showChecked = false) {
    if (closeAssignment.isError) closeAssignment.reset()
    const search = new URLSearchParams(params)
    if (next) search.set('assignment', next)
    else search.delete('assignment')
    if (showChecked) search.set('view', 'checked')
    else search.delete('view')
    setParams(search)
  }
  if (project.role === 'viewer') return <Empty title="Review access required">Ask a project admin for review access.</Empty>
  const current = assignments.data?.find(a => a.id === id)
  const cancelled = !!current?.cancelled_at
  const checked = cancelled || params.get('view') === 'checked'
  const list = assignments.data?.filter(a => !mine || a.assignee === userId) ?? []
  const groups = new Map<string, typeof list>()
  for (const a of list) {
    const key = a.bulk_id ?? a.id
    const group = groups.get(key)
    if (group) group.push(a)
    else groups.set(key, [a])
  }
  const creating = admin && id === 'new'
  const assignee = (uid: string) => uid === userId ? 'You' : project.names.get(uid)
    ?? team.data?.find(m => m.user_id === uid)?.email ?? uid.slice(0, 8)
  function progress(a: typeof list[number]) {
    return a.cancelled_at
      ? 'Cancelled · ' + formatCount(a.checked) + ' checked · ' + formatCount(a.released) + ' released'
      : formatCount(a.checked) + ' of ' + formatCount(a.total) + ' checked'
  }
  function actionButton(rows: typeof list, mode: 'row' | 'detail' | 'group') {
    const first = rows[0]
    const group = mode === 'group'
    const compact = mode === 'row'
    const target = group ? first.bulk_id : first.id
    if (!admin || !target || (!group && first.quality)) return null
    const cancel = !rows.every(a => a.unstarted)
    const done = rows.reduce((sum, a) => sum + a.checked, 0)
    const count = rows.reduce((sum, a) => sum + a.total, 0)
    if (cancel && (!done || done === count)) return null
    const label = (cancel ? 'Cancel' : 'Delete') + (group ? ' group' : ' assignment')
    const who = group ? rows.length + (rows.length === 1 ? ' assignment' : ' assignments') : assignee(first.assignee)
    const message = cancel
      ? formatCount(done) + ' checked · ' + formatCount(count - done) + ' remaining.\n' +
        'Completed checks and review history will stay. Samples with no submissions will be released for reassignment.\n' +
        (first.quality ? 'Partially submitted samples will go to Quality Review for an independent admin. Submit saved drafts first.\n' : '')
      : formatCount(count) + (count === 1 ? ' assigned check.\n' : ' assigned checks.\n') +
        (first.quality ? 'This also removes the linked quality batch.\n' : '') +
        'Samples, labels and review history will stay in the dataset.\n'
    return <Button variant="destructive" size={compact ? 'icon-sm' : 'sm'} disabled={closeAssignment.isPending}
      aria-label={compact ? label + ' ' + first.name + ' for ' + who : label}
      title={label} onClick={() => {
        if (window.confirm(label + ' “' + first.name + '” from “' + first.dataset + '”?\n\n' +
          who + ' · ' + message + 'This cannot be undone.')) {
          closeAssignment.mutate({ target, group, cancel })
        }
      }}>{cancel ? <Ban /> : <Trash2 />}{!compact && label}</Button>
  }
  return <>
    <PageHeading title={creating ? 'New assignment' : admin ? 'Assignments' : 'My assignments'}>
      {id ? <Button variant="outline" onClick={() => open()}><ArrowLeft />All assignments</Button>
        : admin && <Button onClick={() => { setMine(false); open('new') }}><Plus />New assignment</Button>}
    </PageHeading>
    {closeAssignment.isError && <p role="alert" className="text-destructive">{formatSupabaseError(closeAssignment.error)}</p>}
    {creating ? team.isError ? <Failure error={team.error} retry={team.refetch} />
      : team.data ? <AssignmentForm members={team.data} initialDataset={params.get('dataset')} open={open} /> : <Loading />
    : assignments.isPending ? <Loading />
    : assignments.isError && !assignments.data ? <Failure error={assignments.error} retry={assignments.refetch} />
    : current ? <div className="stack">
      <section className="space-y-3 wrap-anywhere">
        <div className="section-heading">
          <h2>{current.name}</h2>
          {admin && <div className="flex flex-wrap items-center gap-4">
            {activity(current.dataset_id, current.id)}
            {actionButton([current], 'detail')}
          </div>}
        </div>
        <p>{current.dataset} · {assignee(current.assignee)} · {progress(current)}</p>
        {!cancelled && <progress aria-label="Assignment progress" className="report-progress" value={current.checked} max={current.total || 1} />}
        {!cancelled && current.assignee !== userId && <p>Read only. Only the assigned member can check these samples.</p>}
      </section>
      {!cancelled && <div className="segmented" role="group" aria-label="Assignment progress filter">
        <button aria-pressed={!checked} onClick={() => open(current.id)}>To check ({formatCount(current.total - current.checked)})</button>
        <button aria-pressed={checked} onClick={() => open(current.id, true)}>Checked ({formatCount(current.checked)})</button>
      </div>}
      {current.quality ? current.assignee === userId
        ? <QualityTasks key={current.id + checked + cancelled} id={current.id} userId={userId} checked={checked} cancelled={cancelled} />
        : <p>Independent submissions are private during annotation.</p>
        : <SampleList key={current.id + checked + cancelled + project.role} datasetId={current.dataset_id} userId={userId}
        assignment={{ id: current.id, assignee: current.assignee, checked, cancelled }} />}
    </div> : id ? <Empty title="Assignment unavailable">Return to the list to choose an assignment.</Empty> : <>
      {admin && <div className="segmented" role="group" aria-label="Assignment scope">
        <button aria-pressed={!mine} onClick={() => setMine(false)}>Team assignments</button>
        <button aria-pressed={mine} onClick={() => setMine(true)}>My assignments</button>
      </div>}
      {!list.length ? <Empty title="No assignments">{admin && !mine
        ? 'Create an assignment to distribute samples for review.' : 'Assignments from your project admins will appear here.'}</Empty>
        : <section className="divide-y">
          {[...groups.entries()].map(([key, group]) => {
            const first = group[0]
            const grouped = admin && !mine && !!first.bulk_id
            const items = group.map(a => <div key={a.id} className="flex items-center gap-2">
              <button className="list-row min-w-0 flex-1 flex-wrap text-left hover:bg-muted"
                onClick={() => open(a.id, a.total > 0 && a.total === a.checked)}>
                <div className="flex-1 min-w-40 wrap-anywhere">
                  <strong>{grouped ? assignee(a.assignee) : a.name}</strong>
                  {!(grouped && a.cancelled_at) && <p className="text-sm">{grouped
                    ? (a.unstarted ?? !a.checked) ? 'Not started' : a.total && a.checked === a.total ? 'Completed' : 'In progress'
                    : a.dataset + ' · ' + assignee(a.assignee) + ' · ' + new Date(a.created_at).toLocaleDateString()}</p>}
                </div>
                <div className="w-48 max-w-full space-y-2">
                  <span className="text-sm">{progress(a)}</span>
                  {!a.cancelled_at && <progress className="report-progress" value={a.checked} max={a.total || 1} />}
                </div>
                <ChevronRight size={18} />
              </button>
              {actionButton([a], 'row')}
            </div>)
            if (!grouped) return items
            const total = group.reduce((n, a) => n + a.total, 0)
            const done = group.reduce((n, a) => n + a.checked, 0)
            const released = group.reduce((n, a) => n + a.released, 0)
            return <details key={key} open className="py-4">
              <summary className="cursor-pointer wrap-anywhere">
                <strong>{first.name}</strong> · {first.dataset} · {group.length} members
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                  {released > 0 && total === done
                    ? <span>Group closed · {formatCount(done)} checked · {formatCount(released)} released</span>
                    : <>
                      <progress aria-label="Group progress" className="report-progress flex-1 min-w-32" value={done} max={total || 1} />
                      <span>{percent(done, total)}% · {formatCount(done)} of {formatCount(total)} checked</span>
                    </>}
                </div>
              </summary>
              <div className="mt-3 flex flex-wrap items-center gap-4">{activity(first.dataset_id, key)}
                {first.quality && <Link className="text-sm text-link underline" to={projectPath(project.id,'quality')+'?batch='+key}>Quality review</Link>}
                {actionButton(group, 'group')}
              </div>
              {first.quality && group.every(a => a.unstarted) &&
                <p className="mt-2 text-sm">Quality assignments share tasks and can only be deleted as a group.</p>}
              <div className="mt-3 pl-4 border-l-2 divide-y">{items}</div>
            </details>
          })}
        </section>}
    </>}
  </>
}
