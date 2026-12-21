// Drive a temporary instance of the shipping SwiftUI surface against a local, isolated demo.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { nativeProgram } from './native-program.mjs'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'
import { olderMessage } from './older-message.mjs'
import { eventPeer } from './native-event-peer.mjs'
import { ledgerTasks } from './learn-fixture.mjs'
import { cardPrompts } from './slack-fixture.mjs'

const [executable, directory, run = 'surface', language = 'zh'] = process.argv.slice(2)
assert.equal(process.platform, 'darwin')
const scenarios = [
  'shell', 'pause', 'compact', 'surface', 'pages', 'panel', 'rooms', 'priority', 'feed', 'task', 'folder', 'link', 'linkside', 'notes', 'bindings',
  'sources', 'outbound', 'amend', 'undo', 'launch', 'checkpoint', 'allowrule', 'dispatch', 'drop', 'events', 'alerts', 'noalerts', 'older', 'palette', 'shared', 'work',
  'recheck', 'interactions', 'arrivals', 'refusal', 'precheck',
]
assert(scenarios.includes(run), 'Unknown scenario. Choose ' + scenarios.join(', '))
assert(['zh', 'en'].includes(language))
const program = realpathSync(executable)
mkdirSync(directory, { recursive: true })
const output = realpathSync(directory)
const resources = realpathSync(resolve(import.meta.dirname, '../../clients/supamec-mac/.build/debug'))
const optionsForRun = {
  arrivals: ['--cards', '--chat-triage'],
  refusal: ['--chat-triage', '--triage-party=third'],
  feed: ['--learn'], undo: ['--cards'], amend: ['--cards'], recheck: ['--cards'],
}
await withDemo(['--paper', '--verify-sources', ...(optionsForRun[run] ?? [])], async host => {
  const { root, api, rows, stateDir } = host
  const pack = (await api('apps')).items.find(a => a.id === 'paper-desk')
  assert(pack.publisher && !pack.installed)
  await api('apps/paper-desk/install', 'POST', { digest: pack.digest })
  if (run === 'arrivals' || run === 'refusal') {
    await api('sources/slack.user/install', 'POST', {})
    const dm = await until(async () => (await api('sessions')).sessions
      .find(row => row.kind === 'person' && row.source?.id === 'slack' && row.canDeliver), 'Slack DM', 20000)
    await new Promise(resolve => setTimeout(resolve, 1000))
    if (run === 'arrivals') {
      for (const message of ['waiting-dm', 'waiting-plan', 'waiting-group', 'share', 'media']) await host.command(message)
      const waiting = await until(async () => {
        const tasks = (await api('ledger')).waiting_other.filter(item => item.systemOfRecord === 'chat')
        return tasks.length === 3 && tasks
      }, 'three promises', 30000)
      assert.equal(waiting.filter(item => dm.authors.includes(item.counterparty?.ref)).length, 2)
      const parts = await until(async () => {
        const messages = (await api('sessions/' + encodeURIComponent(dm.id))).messages.filter(row => row.parts?.length)
        return messages.length === 2 && messages.map(row => row.parts)
      }, 'content parts', 15000)
      assert.deepEqual(parts, [['card'], ['image', 'file']])
    } else {
      await host.command('dm')
      await until(async () => (await api('sources')).items.some(item =>
        item.id === 'slack.user' && item.triage?.reason === 'model_not_first_party'), 'triage refusal', 20000)
    }
  }
  if (run === 'shared') {
    await api('chief/ask', 'POST', { mainConversation: true, question: '核对记录 5174', requestId: crypto.randomUUID() })
    await api('chief/ask', 'POST', { question: 'Private side note 0702', requestId: crypto.randomUUID() })
  }
  if (run === 'feed') {
    const runTask = await ledgerTasks(host)
    const receipt = await runTask(1)
    assert.equal(receipt.plan.decision, 'review')
  }
  // recheck: one automatic send armed on a connected Slack DM, and the write that would hold it for approval broken,
  // the way verify-recheck.mjs injects it. The Mac then lowers that person's level.
  const armed = run === 'recheck' ? await (async () => {
    await api('sources/slack.user/install', 'POST', {})
    const dm = await until(async () => (await api('sessions')).sessions
      .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message', 20000)
    const path = 'sessions/' + encodeURIComponent(dm.id)
    const deliveries = async () => (await api(path + '/deliveries')).items
    await new Promise(resolve => setTimeout(resolve, 1500))
    for (const draft of (await deliveries()).filter(d => d.state === 'draft')) {
      await api(path + '/deliveries/' + encodeURIComponent(draft.id) + '/decision', 'POST', { version: draft.version, decision: 'reject' })
    }
    await api('policy/autonomy', 'PUT', { action: 'reply_1to1', audience: 'known_1to1', level: 'auto_undo' })
    const prior = new Set((await deliveries()).map(d => d.id))
    await host.command('dm')
    const pending = await until(async () => (await deliveries()).find(d => !prior.has(d.id) && d.state === 'draft' && d.level === 'auto_undo'), 'auto_undo card', 20000)
    await host.command('break-downgrade')
    return { dm, path, deliveries, pending }
  })() : undefined
  const card = (await api('ledger')).pending_me.find(c => c.conclusion === '确定 v2 灰度首轮比例')
  assert(card?.id && card.streams?.length === 1)
  // Specs created in the same millisecond can have different roster orders between runs.
  const nextAssistant = run === 'precheck' ? (await api('harness/specs')).specs.find(spec =>
    spec.owner === card.owner && spec.enabled && spec.runtimeId.startsWith('acp:demo-')) : null
  const home = join(root, 'mac')
  mkdirSync(home)
  const events = run === 'events' ? await eventPeer(api) : undefined
  const options = ['-desktop.language', language]
  if (run === 'alerts' || run === 'noalerts') options.push('-desktop.notifications', run === 'alerts' ? 'YES' : 'NO')
  if (run === 'compact') options.push('-supamec.workbench.colorTheme', 'supamec-dakar-night')
  const child = spawn(nativeProgram(program, home), options, {
    cwd: home, stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin',
      MEC_NETWORK_DISABLED: '1', MEC_STATE_DIR: stateDir, PACKAGE_RESOURCE_BUNDLE_PATH: resources,
      ...events?.env,
      CHECK_EPISODE: card.id, CHECK_CORE: host.core, CHECK_OUTPUT: output, CHECK_RUN: run,
      ...(armed && { CHECK_PERSON: armed.dm.id }),
    },
  })
  const done = once(child, 'close')
  const receipts = async () => {
    await host.command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8'))
  }
  const exchange = async (name, verify) => {
    await until(() => child.exitCode !== null || existsSync(join(home, name)), name, 25000)
    if (child.exitCode !== null) return
    await verify()
    writeFileSync(join(home, name + '.ok'), '', { flag: 'wx' })
  }
  // Triage can already have proposed replies before the private reminder is opened.
  const drafts = () => rows('SELECT idempotency_key, state, data FROM personal_outbound_intents ORDER BY idempotency_key')
  let priorDrafts
  const timer = setTimeout(() => child.kill('SIGKILL'), 95_000)
  try {
    if (run === 'arrivals') {
      await exchange('before-nudge', async () => {
        assert.deepEqual(await receipts(), [])
        priorDrafts = drafts()
        assert(priorDrafts.every(row => row.state === 'draft'))
      })
    }
    if (run === 'pause') {
      const check = async stopped => {
        const saved = await api('stop')
        assert.equal(saved.stopped, stopped)
        assert.equal(saved.on, stopped)
        assert.equal(saved.owner, card.owner)
      }
      await exchange('pause-native', async () => {
        await check(true)
        await api('stop', 'POST', { stopped: false, reason: 'session-demo' })
      })
      await exchange('pause-web', async () => {
        await check(false)
        await api('stop', 'POST', { stopped: true, reason: 'session-demo' })
      })
      await exchange('pause-end', async () => {
        await check(false)
        assert.deepEqual(await receipts(), [])
      })
    }
    if (run === 'outbound' || run === 'amend') {
      if (run === 'amend') await exchange('inbound', () => host.command('dm'))
      await exchange('reviewing', async () => {
        assert.deepEqual(await receipts(), [])
        console.log('PASS no delivery before approval in the Mac window.')
      })
    }
    if (run === 'work') {
      await exchange('work-dm', () => host.command('work-dm'))
      await exchange('work-group', async () => {
        assert.deepEqual(await receipts(), [])
        await host.command('work-group')
      })
      await exchange('work-stable', async () => {
        assert.deepEqual(await receipts(), [])
        assert.deepEqual(rows('SELECT state FROM personal_outbound_intents'), [])
        console.log('PASS no draft or write after navigation, task replacement, collapsing the second card and undo.')
      })
      await exchange('work-review', async () => {
        assert.deepEqual(await receipts(), [])
        assert.deepEqual(rows('SELECT state FROM personal_outbound_intents').map(r => r.state), ['draft'])
        console.log('PASS waiting on native red lines with no write.')
      })
    }
    if (run === 'undo') {
      await exchange('inbound', async () => {
        const dm = (await api('sessions')).sessions.find(s => s.kind === 'person' && s.source?.id === 'slack')
        const open = () => api('sessions/' + encodeURIComponent(dm.id))
        const previous = await open()
        await host.command('multiline')
        const current = await until(async () => {
          const data = await open()
          const trigger = data.messages.at(-1)
          return trigger?.text === cardPrompts.multiline && data.delivery?.messageId === trigger.id && data
        }, 'matching multi-line draft', 15000)
        assert.notEqual(current.delivery.id, previous.delivery?.id)
        await host.command('judge-log')
        const calls = JSON.parse(readFileSync(join(stateDir, 'judge-requests.json'), 'utf8'))
        const matches = calls.flatMap(call => JSON.parse(call.context).messages)
          .filter(m => m.eventId === current.delivery.messageId)
        assert.deepEqual(matches.map(m => m.text), [cardPrompts.multiline])
        assert.equal(current.delivery.undo?.visibleMs, 0)
        assert.equal(current.delivery.text.split('\n').length, 16)
        console.log('PASS distinct card matched its trigger and the only model request for it.')
      })
      await exchange('hidden', async () => {
        assert.deepEqual(await receipts(), [])
      })
    }
    if (run === 'alerts' || run === 'noalerts') {
      const person = (await api('sessions')).sessions.find(row => row.kind === 'person' && row.title === '小林')
      assert(person && !person.muted)
      const batch = name => host.command('test-alert ' + name + ' ' + person.id)
      await exchange('alert-batch', () => batch('batch'))
      if (run === 'alerts') {
        await exchange('alert-masked', () => batch('masked'))
        await exchange('alert-muted', async () => {
          await api('sessions/' + encodeURIComponent(person.id), 'PATCH', { muted: true })
          await batch('muted')
        })
      }
    }
    if (run === 'older') {
      for (const action of ['edit','recall']) await exchange('older-' + action, async () => {
        const proof = await olderMessage(api, stateDir, action)
        writeFileSync(join(output, action + '.json'), JSON.stringify(proof), { flag: 'wx' })
        console.log('Older message', action, 'rows', proof.before.length, proof.after.length, 'preview unchanged')
      })
    }
    if (run === 'recheck') {
      await exchange('recheck-shown', async () => {
        assert.equal((await api(armed.path)).session.level, 'draft')
        assert.equal((await armed.deliveries()).find(d => d.id === armed.pending.id).state, 'draft')
        console.log('PASS the level was saved as draft and the armed card is still an unsent draft')
      })
      await exchange('recheck-healed', () => host.command('heal-downgrade'))
    }
    await events?.verify(exchange)
    const sample = () => readFileSync(join(host.workspace, 'sample.txt'), 'utf8')
    const approvals = () => rows('SELECT tool_name, status, decided_at, consumed_at FROM harness_approvals')
    const phases = () => rows('SELECT phase FROM workspace_checkpoints').map(record => record.phase)
    if (run === 'checkpoint' || run === 'allowrule') {
      const rules = () => rows("SELECT target_pattern FROM tool_rules WHERE owner=? AND scope_level='tool' AND effect='always_allow' ORDER BY target_pattern", card.owner)
        .map(row => row.target_pattern)
      const initial = rules()
      assert(!initial.includes('acp.edit'))
      await exchange('before-edit', async () => {
        assert.equal(sample(), 'sample before\n')
        assert.deepEqual(approvals().map(a => a.status), ['pending'])
        assert.deepEqual(phases(), ['capturing'])
        console.log('PASS pending edit left the file unchanged.')
      })
      await exchange('after-edit', async () => {
        assert.equal(sample(), 'sample after\n')
        const decision = approvals()
        console.log('Native decision', decision, phases())
        assert.equal(decision.length, 1)
        assert.equal(decision[0].tool_name, 'acp.edit')
        assert.equal(decision[0].status, 'approved')
        assert(decision[0].decided_at && decision[0].consumed_at >= decision[0].decided_at)
        assert.deepEqual(phases(), ['ready'])
        const expected = run === 'allowrule' ? ['acp.edit'] : []
        assert.deepEqual(rules(), [...initial, ...expected].sort())
        console.log('PASS recorded new rules', expected)
      })
      await exchange('before-restore', async () => {
        assert.equal(sample(), 'sample after\n')
        assert.deepEqual(phases(), ['ready'])
      })
    }
    const [status] = await done
    const entries = rows(`SELECT state, approved_at, submitted_at, rejected_explicit, target, action_intent_json AS payload
      FROM personal_outbound_intents WHERE source_ref LIKE 'scenario:%' ORDER BY rowid`)
    console.log('Ledger', entries.map(({ state, approved_at, submitted_at, payload }) =>
      ({ state, approved_at, submitted_at, order: JSON.parse(payload).payload.input })))
    assert.equal(status, 0)
    if (run === 'arrivals') {
      assert.deepEqual(await receipts(), [])
      assert(priorDrafts)
      assert.deepEqual(drafts(), priorDrafts)
      console.log('PASS no write or new intent, unchanged triage drafts', priorDrafts.length)
    } else if (run === 'outbound' || run === 'amend') {
      const items = await receipts()
      assert.equal(items.length, 1)
      assert.equal(items[0].text, 'Checked the local sample.')
      console.log('PASS one fixture receipt after manual approval.')
    } else if (run === 'work') {
      const items = await receipts()
      assert.equal(items.length, 1)
      assert.equal(items[0].channel, 'CLAUNCH')
      const intents = rows("SELECT data FROM personal_outbound_intents").map(r => JSON.parse(r.data))
      assert.equal(intents.length, 1)
      const [intent] = intents
      assert.equal(intent.state, 'confirmed')
      assert.equal(intent.evidence.kind, 'read_back')
      assert.equal(intent.sourceReply.obligations.length, 1)
      assert(items[0].text.includes('核对灰度看板版本号'))
      console.log('PASS exactly one group write and independent native receipt.')
    } else {
      assert.deepEqual(await receipts(), [])
    }
    if (run === 'checkpoint' || run === 'allowrule') {
      assert.equal(sample(), 'sample before\n')
      assert.deepEqual(phases(), ['reverted'])
      assert.equal(approvals().length, 1)
      console.log('PASS file restored by native checkpoint and single approval consumed.')
    }
    if (run === 'shared') {
      const chief = (await api('sessions')).sessions.find(s => s.kind === 'superagent')
      const messages = async () => (await api('sessions/' + encodeURIComponent(chief.id))).messages
      const before = await messages()
      assert.deepEqual(before.map(m => m.isSelf), [true, false, true, false])
      assert.deepEqual(before.filter(m => m.isSelf).map(m => m.text), ['核对记录 5174', 'Check from Mac 2906'])
      assert(!JSON.stringify(before).includes('0702'))
      await host.command('restart')
      assert.deepEqual(await messages(), before)
      console.log('PASS two main turns survive restart with no private side note.')
    }
    if (run === 'precheck') {
      assert(nextAssistant)
      const assigned = rows(`SELECT r.origin_ref, r.origin_stream, s.agent_spec_id, s.session_id, s.turns, s.runtime_id, s.applied_model, s.model
        FROM runs r JOIN sessions s ON s.run_id = r.run_id WHERE r.owner = ? ORDER BY r.rowid`, card.owner)
      assert.equal(assigned.length, 3)
      assert.equal(new Set(assigned.map(entry => entry.origin_ref)).size, 3)
      const pending = (await api('ledger')).pending_me
      for (const job of assigned) {
        assert(pending.some(item => item.id === job.origin_ref && item.streams.includes(job.origin_stream)))
        assert.equal(job.agent_spec_id, nextAssistant.specId)
        assert.equal(job.runtime_id, nextAssistant.runtimeId)
        assert.equal(job.applied_model ?? job.model, nextAssistant.model)
        assert.equal(job.turns, 1)
        const { transcript } = await api('harness/sessions/' + encodeURIComponent(job.session_id) + '/transcript')
        assert.deepEqual(transcript.map(row => row.role), ['user', 'assistant'])
        assert(transcript[1].content.includes('[' + nextAssistant.model + ']'))
      }
      assert.deepEqual(await receipts(), [])
      assert.equal(rows('SELECT count(*) AS n FROM personal_outbound_intents')[0].n, 0)
      console.log('PASS three distinct tasks, three ACP answers, no outgoing message or intent.')
    }
    if (run === 'dispatch' || run === 'drop') {
      const runs = rows(`SELECT r.origin_stream, r.origin_ref, r.title, s.agent_spec_id,
        s.session_id, s.runtime_id, s.model, s.applied_model, s.state, s.turns, s.used_tokens
        FROM runs r JOIN sessions s ON s.run_id = r.run_id WHERE r.owner = ?`, card.owner)
      console.log('Dispatch', runs)
      assert.equal(runs.length, 1)
      const [record] = runs
      assert.equal(record.origin_ref, card.id)
      assert.equal(record.origin_stream, card.streams[0])
      assert(record.title.includes(card.conclusion))
      assert.equal(record.agent_spec_id, 'demo-researcher')
      assert.equal(record.runtime_id, 'acp:demo-opencode')
      assert.equal(record.applied_model ?? record.model, 'fixture-a')
      assert.equal(record.turns, 1)
      assert.equal(record.used_tokens, 0)
      const { transcript } = await api('harness/sessions/' + encodeURIComponent(record.session_id) + '/transcript')
      const answers = transcript.filter(message => message.role === 'assistant')
      assert.equal(answers.length, 1)
      assert(answers[0].content.includes(card.conclusion))
      assert(answers[0].content.includes('[fixture-a]'))
      assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant'])
      assert(transcript[0].content.includes(card.conclusion))
      const endpoint = 'harness/sessions/' + encodeURIComponent(record.session_id)
      const followUp = 'Confirm this example again.'
      await api(endpoint + '/steer', 'POST', { message: followUp })
      const history = await until(async () => {
        const { transcript } = await api(endpoint + '/transcript')
        return transcript.length === 4 && transcript
      }, 'second ACP answer')
      assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user', 'assistant'])
      assert.equal(history[2].content, followUp)
      assert(history[3].content.includes(followUp))
      await host.command('restart')
      assert.deepEqual((await api(endpoint + '/transcript')).transcript, history)
      assert.equal(rows('SELECT turns FROM sessions WHERE session_id = ?', record.session_id)[0].turns, 2)
      console.log('PASS one ACP execution for this card, stream, assistant and model. Two turns survived restart.')
    }
    if (run === 'surface') {
      const order = { symbol: 'COVE', side: 'buy', quantity: 12, limitPrice: 84.25 }
      assert.equal(entries.length, 2)
      const [denied, confirmed] = entries
      assert.notEqual(denied.state, 'confirmed')
      assert.equal(denied.rejected_explicit, 1)
      assert(!denied.approved_at && !denied.submitted_at)
      assert.equal(confirmed.state, 'confirmed')
      assert(confirmed.approved_at && confirmed.submitted_at)
      assert.match(confirmed.target, /^ref:simulation\//u)
      for (const entry of entries) assert.deepEqual(JSON.parse(entry.payload).payload.input, order)
      console.log('PASS one denied order without submission and one local paper receipt from the native product window.')
    }
  } finally {
    events?.close()
    clearTimeout(timer)
    if (child.exitCode === null) child.kill('SIGTERM')
  }
})
