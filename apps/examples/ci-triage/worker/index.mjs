export async function start(sdk) {
  const items = (await sdk.storage.get('triage')) || []
  sdk.data.publish('triage', { items, updatedAt: Date.now() })
}

export async function onAction(actionId, args, sdk) {
  if (actionId !== 'triage_failure') return { ok: false }
  const items = (await sdk.storage.get('triage')) || []
  const entry = {
    runId: String(args.runId || 'run'),
    category: String(args.category || 'flake'),
    recommendation: String(args.recommendation || 'hold'),
    at: Date.now(),
  }
  items.unshift(entry)
  await sdk.storage.set('triage', items.slice(0, 100))
  sdk.data.publish('triage', { items: items.slice(0, 30), updatedAt: Date.now() })
  return { ok: true, entry }
}
