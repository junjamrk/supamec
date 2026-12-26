export async function start(sdk) {
  const items = (await sdk.storage.get('repairs')) || []
  sdk.data.publish('repairs', { items, updatedAt: Date.now() })
}

export async function onAction(actionId, args, sdk) {
  if (actionId !== 'record_candidate') return { ok: false }
  const items = (await sdk.storage.get('repairs')) || []
  const item = {
    caseId: String(args.caseId || 'case'),
    patch: String(args.patch || ''),
    verified: Boolean(args.verified),
    at: Date.now(),
  }
  items.unshift(item)
  await sdk.storage.set('repairs', items.slice(0, 100))
  sdk.data.publish('repairs', { items: items.slice(0, 30), updatedAt: Date.now() })
  sdk.emitChange({
    eventName: 'ci_repair_candidate',
    summary: `CI 修复候选 ${item.caseId} (${item.verified ? 'verified' : 'pending'})`,
    status: item.verified ? 'resolved' : 'progressed',
    stateDelta: item,
  })
  return { ok: true, item }
}
