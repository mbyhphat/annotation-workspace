import { useInfiniteQuery, useQuery, type QueryClient } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase/client'
import type { Config } from '../assignments/cross-distribution'
import type { Annotation, Draft } from '../review/model'

export type Batch = {
  id: string; dataset_id: string; name: string; dataset: string; config: Config & { shared: number }
  orphaned: { sample: string; index: number; reviewer: string; reviewers: string[]; shared: boolean; version: number; revision: boolean }[]
  participants: string[]; pending: number; uncovered: number; needs_admin: number; created_at: string; created_by: string
}
export type Task = {
  id: string; sample_index: number; language: string; source: Draft; draft: Draft | null
  checked_at: string | null; revision: number; feedback: string | null; can_edit: boolean
}
export type Answer = { reviewer: string; revision: number; body: Draft; flag: string | null; submitted_at: string }
export type Item = {
  batch: string; sample: string; sample_index: number; language: string; mode: string; source_version: number
  reviewers: string[]; original: Annotation[]; source_text: string; answers: Answer[]; version: number
  current_sample: (Draft & { version: number }) | null
  audit: boolean; disputed: boolean; flagged: boolean; partial: boolean; state: string; decision: Draft | null
  history: { action: string; actor: string; details: { note: string; reviewers?: string[] }; created_at: string }[]
  manager: string | null; ready_at: string | null; applied_at: string | null; applied_version: number | null; stratum: string; probability: number
}

export function useQualityAccess(project: string) {
  return useQuery({ queryKey: ['quality-access', project], queryFn: async () => {
    const { data, error } = await supabase.rpc('quality_access', { p_project: project })
    if (error) throw error
    return data
  }, staleTime: 30000 })
}
export function useBatches(project: string, enabled = true) {
  return useQuery({ queryKey: ['quality', 'batches', project], enabled, queryFn: async () => {
    const { data, error } = await supabase.rpc('quality_batches', { p_project: project })
    if (error) throw error
    return data as Batch[]
  }, refetchInterval: 60000 })
}
export type TaskPage = { rows: Task[]; pending: number; next?: number }
export function useTasks(id: string, view: string, search: string) {
  const queryKey = ['quality', 'tasks', id, view, search]
  const query = useInfiniteQuery({
    queryKey, initialPageParam: -1, gcTime: 0, refetchOnMount: 'always',
    queryFn: async ({ pageParam, signal }): Promise<TaskPage> => {
      const { data, error } = await supabase.rpc('quality_task_page', {
        p_assignment: id, p_after: pageParam, p_view: view, p_search: search,
      }).abortSignal(signal)
      if (error) throw error
      const { rows, pending } = data as TaskPage
      return { rows: rows.slice(0, 50), pending, next: rows.length > 50 ? rows[49].sample_index : undefined }
    },
    getNextPageParam: page => page.next,
  })
  return { ...query, queryKey }
}

export type QueueEntry = Pick<Item, 'sample'|'sample_index'|'reviewers'|'manager'|'audit'|'disputed'|'flagged'|'partial'|'state'|'version'> & { labels: string[] }
export type Preview = Pick<Item, 'sample'|'sample_index'|'reviewers'|'source_text'|'original'|'language'|'source_version'> & {
  answers: Pick<Answer, 'reviewer'|'revision'|'body'>[]
}
async function reportPage(id: string, scope: string, after: number, signal: AbortSignal) {
  const { data, error } = await supabase.rpc('quality_report', {
    p_batch: id, p_scope: scope, p_after: after,
  }).abortSignal(signal)
  if (error) throw error
  return data
}

// Every submission, reassignment and decision advances the item's version.
// Poll the authorized revision first, preserving the loaded report when nothing changed.
function useBatchReport<T>(id: string, scope: string, load: (signal: AbortSignal) => Promise<T>) {
  const queryKey = ['quality', 'report', id, scope]
  return useQuery({ queryKey, gcTime: 0, refetchInterval: 60000,
    queryFn: async ({ client, signal }) => {
      const revision = await reportPage(id, 'revision', -1, signal)
      const cached = client.getQueryData<{ revision: number; rows: T }>(queryKey)
      if (cached && revision === cached.revision && !client.getQueryState(queryKey)?.isInvalidated) return cached
      return { revision: revision as number, rows: await load(signal) }
    },
    select: result => result.rows,
  })
}
async function pages<T extends { sample_index: number }>(id: string, scope: string, signal: AbortSignal) {
  const rows: T[] = []
  for (;;) {
    const page = await reportPage(id, scope, rows.at(-1)?.sample_index ?? -1, signal) as T[]
    rows.push(...page)
    if (page.length < 200) return rows
  }
}
export function useReport(id: string) {
  return useBatchReport(id, 'metrics', async signal => {
    const items = await pages<Item>(id, 'metrics', signal)
    // The metrics response omits fields identical to the immutable source.
    return items.map(item => ({ ...item, answers: item.answers.map(answer => ({
      ...answer, body: {
        text: answer.body.text ?? item.source_text,
        annotations: answer.body.annotations ?? item.original,
      },
    })) }))
  })
}
type Audit = {
  samples: number; partial: number; reviewed: number; requested: number; disputed: number; resolved: number; minutes: number | null
  eligible: number; sampled: number; approved: number; different: number
  reviewers: Record<string, { submitted: number; audited: number; passed: number; matches: number; total: number; requests: number }>
}
export function useAudit(id: string) {
  return useBatchReport(id, 'audit', async signal => {
    const { data, error } = await supabase.rpc('quality_audit', { p_batch: id }).abortSignal(signal)
    if (error) throw error
    return data as Audit
  })
}
export function useQueue(id: string) {
  return useBatchReport(id, 'index', signal => pages<QueueEntry>(id, 'index', signal))
}
export function usePreviews(id: string, entries: QueueEntry[], all: boolean) {
  return useInfiniteQuery({
    queryKey: ['quality', 'previews', id, all, entries.map(e => [e.sample, e.version])], gcTime: 0,
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const rows: Preview[] = []
      const end = all ? entries.length : Math.min(pageParam + 50, entries.length)
      for (let i = pageParam; i < end; i += 50) {
        const { data, error } = await supabase.rpc('quality_previews', {
          p_batch: id, p_samples: entries.slice(i, i+50).map(e => e.sample),
        }).abortSignal(signal)
        if (error) throw error
        rows.push(...data as Preview[])
      }
      return { rows, next: end < entries.length ? end : undefined }
    },
    getNextPageParam: page => page.next,
  })
}
export function useDetail(id: string, entry?: QueueEntry) {
  return useQuery({
    queryKey: ['quality', 'detail', id, entry?.sample, entry?.version], enabled: !!entry, gcTime: 0,
    queryFn: async ({ signal }) => {
      const [item] = await reportPage(id, 'detail', entry!.sample_index, signal) as Item[]
      if (!item || item.sample !== entry!.sample) throw new Error('This sample is no longer available.')
      return item
    },
  })
}
export function refresh(client: QueryClient) {
  for (const prefix of ['quality', 'assignments', 'samples', 'statistics', 'bulk-assignment'])
    void client.invalidateQueries({ queryKey: [prefix] })
}
