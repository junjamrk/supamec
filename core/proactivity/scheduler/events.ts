// Adapted from Cindy packages/maker-scheduler/src/webhook-queue.ts,
// packages/maker-scheduler/src/webhook-formats.ts, packages/maker-scheduler/src/pr-trigger.ts
// and packages/maker-scheduler/src/github-item.ts (17b5d3c3).
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changed to match local EventTriggerInput payloads, without polling, endpoints or a separate queue.
import { z } from 'zod'
import type { EventTriggerInput, RoutineRecord } from '../routine-types.ts'

const githubPr = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100})\/pull\/([1-9]\d*)\/?$/i
const gitlabMr = /^https:\/\/([a-z\d](?:[a-z\d.-]*[a-z\d])?)\/((?:[a-z\d_.-]+\/)+[a-z\d_.-]+)\/-\/merge_requests\/([1-9]\d*)\/?$/i

function parsePr(input: string) {
  if (input.length > 2048) return
  const url = input.trim().toLowerCase().replace(/\/$/u, '')
  const github = githubPr.exec(url)
  const gitlab = github ? null : gitlabMr.exec(url)
  const host = github ? 'github.com' : gitlab?.[1]
  const repository = github?.[1] ?? gitlab?.[2]
  const number = Number(github?.[2] ?? gitlab?.[3])
  if (!host || !repository || !Number.isSafeInteger(number) || gitlab?.[1] === 'github.com') return
  if (repository.split('/').some(part => part === '.' || part === '..')) return
  try {
    if (new URL(url).hostname !== host) return
  } catch {
    return
  }
  return { url, host, repository, number, provider: github ? 'github' : 'gitlab' }
}

const itemNumber = z.number().int().positive().safe()
const repository = z.string().regex(/^[a-z\d_.-]+(?:\/[a-z\d_.-]+)+$/iu)
  .refine(path => !path.split('/').some(part => part === '.' || part === '..'))
const webhookSource = z.union([
  z.object({
    preset: z.literal('github-app'),
    repositories: z.array(repository).min(1).max(50),
    number: itemNumber.optional(),
  }).strict().refine(s => s.number === undefined || s.repositories.length === 1),
  z.object({
    preset: z.enum(['github', 'gitea', 'bitbucket', 'linear', 'gitlab', 'gitlab-token', 'standard-webhooks', 'stripe']),
    repository: repository.optional(),
    number: itemNumber.optional(),
  }).strict().refine(s => s.number === undefined || s.repository !== undefined),
])

export const eventTriggerFields = {
  webhookTrigger: z.object({
    events: z.array(z.string().trim().regex(/^[a-z\d_.:-]{1,100}$/iu)).max(32).optional(),
    source: webhookSource.optional(),
  }).strict().optional(),
  prTrigger: z.object({
    url: z.string(),
    change: z.enum(['any', 'merged', 'review', 'ci']),
  }).strict().optional(),
}

const triggerFilters = z.object(eventTriggerFields).refine(value => !(value.prTrigger && value.webhookTrigger))

export type EventTriggerFilters = z.infer<typeof triggerFilters>

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function webhookFields(input: EventTriggerInput) {
  const body = input.payload ?? {}
  const pr = object(body.pull_request)
  const mr = object(body.merge_request)
  const attributes = object(body.object_attributes)
  const checks = object(body.check_suite ?? body.check_run).pull_requests
  const check = Array.isArray(checks) ? object(checks[0]) : {}
  const event = text(body.event) ?? text(body.object_kind) ?? input.kind
  const action = text(body.action) ?? text(attributes.action)
  const repository = text(body.repository) ?? text(object(body.repository).full_name) ?? text(object(body.project).path_with_namespace)
  const number = pr.number ?? mr.iid ?? attributes.iid ?? object(body.issue).number ?? check.number ?? body.number
  const url = text(pr.html_url) ?? text(mr.url) ?? text(attributes.url) ?? text(body.url)
  return { event, action, repository: repository?.toLowerCase(), number, url, merged: (pr.merged ?? body.merged) === true }
}

function matchesWebhook(trigger: NonNullable<EventTriggerFilters['webhookTrigger']>, input: EventTriggerInput): boolean {
  const { event, action, repository, number } = webhookFields(input)
  const { source, events } = trigger
  if (input.kind !== 'webhook' && !text(input.payload?.event) && !text(input.payload?.object_kind) &&
      !(events?.length && input.payload)) return false
  if (events?.length && !events.includes(event) && !(action && events.includes(`${event}.${action}`))) return false
  if (!source) return true
  const provider = source.preset === 'github-app' ? 'github' : source.preset === 'gitlab-token' ? 'gitlab' : source.preset
  if (input.source && input.source !== provider && input.source !== source.preset) return false
  if (source.number !== undefined && number !== source.number) return false
  if (source.preset === 'github-app') return source.repositories.some(repo => repo.toLowerCase() === repository)
  return source.repository === undefined || source.repository.toLowerCase() === repository
}

function matchesPr(trigger: NonNullable<EventTriggerFilters['prTrigger']>, input: EventTriggerInput): boolean {
  const { event, action, repository, number, url, merged } = webhookFields(input)
  const target = parsePr(trigger.url)
  if (!target) return false
  if (input.source && input.source !== target.provider &&
      !(target.provider === 'github' && input.source === 'github-app')) return false
  if (repository !== undefined && repository !== target.repository) return false
  if (number !== undefined && number !== target.number) return false
  if (url !== undefined) {
    if (parsePr(url)?.url !== target.url) return false
  } else if (!repository || !number || (target.provider === 'gitlab' && target.host !== 'gitlab.com')) {
    return false
  }

  const change = input.payload?.change
  if (event === 'pr' || event === 'pr-status') return trigger.change === 'any' || trigger.change === change
  const name = action && !event.includes('.') ? `${event}.${action}` : event
  const review = /^(pull_request_review|pull_request_review_comment|pull_request_review_thread|issue_comment)$/u.test(event)
    || ['merge_request.comment', 'merge_request.approved', 'merge_request.approval'].includes(name)
  const ci = ['check_run', 'check_suite', 'status', 'workflow_run', 'pipeline'].includes(event) || name === 'merge_request.pipeline'
  const isMerge = name === 'pull_request.merged' || (name === 'pull_request.closed' && merged)
    || name === 'merge_request.merged' || name === 'merge_request.merge'
  switch (trigger.change) {
    case 'review': return review
    case 'ci': return ci
    case 'merged': return isMerge
    case 'any': return review || ci || isMerge || event === 'pull_request' || event === 'merge_request' || event.startsWith('merge_request.')
  }
}

export function matchesRoutineEvent(
  routine: Pick<RoutineRecord, 'kind' | 'match'>,
  event: EventTriggerInput,
): boolean {
  if (routine.kind !== 'event' && routine.kind !== 'watch_diff') return false
  if (routine.kind === 'watch_diff' && event.kind !== 'watch_diff') return false
  const m = routine.match ?? {}
  if (m.eventKind && m.eventKind !== event.kind) return false
  if (m.source && m.source !== event.source) return false
  if (m.stream && m.stream !== event.stream) return false
  if (m.category && m.category !== event.category) return false
  if (m.sender && m.sender !== event.sender) return false
  if (m.webhookTrigger !== undefined || m.prTrigger !== undefined) {
    const parsed = triggerFilters.safeParse(m)
    if (!parsed.success) return false
    const { webhookTrigger, prTrigger } = parsed.data
    if (webhookTrigger && !matchesWebhook(webhookTrigger, event)) return false
    if (prTrigger && !matchesPr(prTrigger, event)) return false
  }
  let matchesText = true
  if (m.textPattern) {
    try {
      matchesText = new RegExp(m.textPattern, 'u').test(event.text ?? '')
    } catch {
      matchesText = (event.text ?? '').includes(m.textPattern)
    }
  }
  const targetPath = typeof event.payload?.path === 'string' ? event.payload.path : (event.text ?? '')
  let matchesPaths = true
  if (Array.isArray(m.paths) && m.paths.length > 0) {
    matchesPaths = m.paths.some((p) => {
      if (typeof p !== 'string' || !p.trim()) return false
      const clean = p.trim()
      return targetPath === clean || targetPath.startsWith(clean.endsWith('/') ? clean : `${clean}/`) || targetPath.includes(clean)
    })
  }
  let matchesGlob = true
  if (typeof m.glob === 'string' && m.glob.trim()) {
    const escaped = m.glob
      .trim()
      .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
      .replace(/\*\*/gu, '\0')
      .replace(/\*/gu, '[^/]*')
      .replace(/\0/gu, '.*')
      .replace(/\?/gu, '[^/]')
    matchesGlob = new RegExp(`(?:^|/)${escaped}$`, 'u').test(targetPath) || new RegExp(`^${escaped}$`, 'u').test(targetPath)
  }
  return matchesText && matchesPaths && matchesGlob
}
