export async function start(sdk) {
  const rows = (await sdk.storage.get('commitments')) || []
  sdk.data.publish('commitments', { rows, updatedAt: Date.now() })
}

export async function onAction(actionId, args, sdk) {
  if (actionId !== 'upsert_commitment') return { ok: false }
  const rows = (await sdk.storage.get('commitments')) || []
  const id = String(args.id || `c_${Date.now()}`)
  const revision = Math.max(1, Math.trunc(Number(args.revision || 1)))
  const existingIdx = rows.findIndex((r) => r.id === id)
  if (existingIdx >= 0 && rows[existingIdx].revision >= revision) {
    return { ok: true, deduplicated: true, entry: rows[existingIdx] }
  }
  const entry = {
    id,
    revision,
    direction: args.direction === 'waiting_other' ? 'waiting_other' : 'owed_by_me',
    counterpart: String(args.counterpart || ''),
    summary: String(args.summary || ''),
    dueAtIso: args.dueAtIso ? String(args.dueAtIso) : null,
    updatedAt: Date.now(),
  }
  if (existingIdx >= 0) rows[existingIdx] = entry
  else rows.unshift(entry)
  await sdk.storage.set('commitments', rows.slice(0, 200))
  sdk.data.publish('commitments', { rows: rows.slice(0, 50), updatedAt: Date.now() })
  sdk.emitChange({
    eventName: 'commitment_updated',
    summary: `${entry.direction === 'owed_by_me' ? '我承诺' : '等待对方'} (${entry.counterpart}): ${entry.summary}`,
    status: 'progressed',
    stateDelta: entry,
  })
  return { ok: true, entry }
}
