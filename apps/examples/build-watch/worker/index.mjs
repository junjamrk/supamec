export async function start(sdk) {
  const runs = (await sdk.storage.get('runs')) || []
  sdk.data.publish('builds', { runs, updatedAt: Date.now() })
}

export async function onAction(actionId, args, sdk) {
  if (actionId !== 'record_build') return { ok: false }
  const runs = (await sdk.storage.get('runs')) || []
  const entry = {
    commit: String(args.commit || 'unknown'),
    stage: String(args.stage || 'test'),
    status: String(args.status || 'passed'),
    summary: String(args.summary || ''),
    at: Date.now(),
  }
  runs.unshift(entry)
  await sdk.storage.set('runs', runs.slice(0, 100))
  sdk.data.publish('builds', { runs: runs.slice(0, 30), updatedAt: Date.now() })
  if (entry.status === 'failed') {
    sdk.emitChange({
      eventName: 'build_failed',
      summary: `构建失败 ${entry.commit} (${entry.stage}): ${entry.summary}`,
      status: 'new',
      stateDelta: entry,
    })
  }
  return { ok: true, entry }
}
