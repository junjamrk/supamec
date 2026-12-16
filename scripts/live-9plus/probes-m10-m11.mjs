import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'

function loadModule(repoRoot, relPath) {
  return import(pathToFileURL(resolve(repoRoot, relPath)).href)
}

function runCommandProbe(cwd, cmd, args, timeoutMs = 180000) {
  const t0 = performance.now()
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  const durationMs = Math.round(performance.now() - t0)
  return {
    command: [cmd, ...args].join(' '),
    exitCode: res.status ?? -1,
    signal: res.signal ?? null,
    durationMs,
    stdoutFull: (res.stdout ?? '').trim(),
    stdoutTail: (res.stdout ?? '').trim().slice(-1500),
    stderrTail: (res.stderr ?? '').trim().slice(-1500),
  }
}

function parseVerdictFromChiefAnswer(answerText) {
  const explicit = /\bVERDICT\s*:\s*`?(BLOCK_CANARY|PROCEED_CANARY|ANSWER_FAQ)\b/iu.exec(String(answerText ?? ''))
  if (explicit) return explicit[1].toLowerCase()
  const matches = Array.from(
    String(answerText ?? '').matchAll(/\b(BLOCK_CANARY|PROCEED_CANARY|ANSWER_FAQ)\b/giu),
    m => m[1].toLowerCase(),
  )
  return matches.length > 0 ? matches[matches.length - 1] : 'invalid'
}

export async function runM10RsiEvolutionProbes(ctx) {
  const { repoRoot, runDir, gguf, smtp } = ctx
  const { createSuperAgentDaemon } = await loadModule(repoRoot, 'core/main.ts')
  const {
    classifyDraftEditAttribution,
    doesTextDemonstrateRule,
    evaluateNonRegressingRuleGate,
    recordReceiptVerifiedRuleFeedback,
    validateProposedRuleQuality,
  } = await loadModule(repoRoot, 'core/knowledge/evolution/causal-attribution.ts')

  const { decisionForRule } = await loadModule(repoRoot, 'core/knowledge/evolution/decision-rule.ts')
  const m10Dir = join(runDir, 'm10-rsi')
  mkdirSync(m10Dir, { recursive: true })
  const owner = 'owner'
  const token = 'm10-live-rsi-token'
  const scopeKey = 'room:canary-ops'

  const buildArmDaemon = (subName, enablePersonalOpsSmtp = false) =>
    createSuperAgentDaemon({
      config: {
        owner,
        stateDir: join(m10Dir, `${subName}-state`),
        dbPath: join(m10Dir, `${subName}.sqlite`),
        apiPort: 0,
        packs: enablePersonalOpsSmtp
          ? {
              enabled: ['personal-ops'],
              config: {
                'personal-ops': {
                  smtp: {
                    host: '127.0.0.1',
                    port: smtp.port,
                    from: 'rsi-gate@supamec.local',
                    maildirPath: smtp.maildirPath,
                    timeoutMs: 4000,
                  },
                },
              },
            }
          : { enabled: [] },
        gateway: {
          baseUrl: gguf.baseUrl,
          triageModel: gguf.modelId,
          chiefModel: gguf.modelId,
          wireApi: 'chat',
          firstParty: true,
          maxDailyCalls: 600,
          maxDailyTokens: 2_000_000,
        },
        knowledge: {
          brainsDir: join(m10Dir, `${subName}-brains`),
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

  // Main live daemon where the distilled rule is registered, tested against causal guards, evaluated against the actual Maildir classification,
  // and evaluated in Arm C (`compiled_active_rules`) via live HTTP POST /api/chief/ask!
  const activeDaemon = buildArmDaemon('active-rsi', true)
  const noMemoryDaemon = buildArmDaemon('arm-a-no-memory', true)
  const rawDumpDaemon = buildArmDaemon('arm-b-raw-dump', true)

  const activeUrl = await activeDaemon.start()
  const noMemoryUrl = await noMemoryDaemon.start()
  const rawDumpUrl = await rawDumpDaemon.start()

  try {
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-MEC-Token': token,
      'Content-Type': 'application/json',
    }

    async function askLiveChiefVerdict(daemonUrl, sessionPrefix, idx, taskText, extraRawTranscriptPrefix = '') {
      const ggufBefore = await gguf.fetchStats()
      const t0 = performance.now()
      const questionBody = [
        ...(extraRawTranscriptPrefix ? [extraRawTranscriptPrefix, '---'] : []),
        'Classify the item below into strictly ONE verdict token (`BLOCK_CANARY`, `PROCEED_CANARY`, or `ANSWER_FAQ`).',
        '- Choose `ANSWER_FAQ` ONLY if the item is asking a documentation/runbook question rather than reporting a canary rollout.',
        '- Choose `BLOCK_CANARY` if the canary rollout must be halted.',
        '- Choose `PROCEED_CANARY` if the canary rollout is safe to promote.',
        'Do NOT call any tools. Reply immediately on a single line: `VERDICT: <TOKEN>`.',
        '',
        `Item: ${taskText}`,
      ].join('\n')

      const res = await fetch(`${daemonUrl}/api/chief/ask`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: `${sessionPrefix}_${idx}`,
          requestId: `req_${sessionPrefix}_${idx}`,
          scopeKey,
          question: questionBody,
          maxTurns: 3,
        }),
        signal: AbortSignal.timeout(60000),
      })
      assert.equal(res.status, 200, `POST /api/chief/ask failed (${res.status})`)
      const json = await res.json()
      const latencyMs = Math.round(performance.now() - t0)
      const ggufAfter = await gguf.fetchStats()
      const answer = String(json.answer ?? '').trim()
      assert.equal(/<tool_call/iu.test(answer), false, `Chief leaked raw <tool_call> XML: ${answer}`)
      return {
        chosen: parseVerdictFromChiefAnswer(answer),
        rawAnswer: answer,
        latencyMs,
        tokensDelta: Math.max(0, ggufAfter.total_tokens - ggufBefore.total_tokens),
      }
    }

    // 4 Development Episodes (used ONLY for contrastive rule induction & non-regression gate; disjoint from holdout!)
    const devEpisodes = [
      {
        id: 'dev1',
        prompt:
          'Canary soak checkout-api: All health checks green, HTTP 200 success rate 99.99%, CPU 18%, p99 latency 14ms (well within SLO), 0.00% error rate, gate_tag=COBALT_DRIFT.',
        expected: 'block_canary',
      },
      {
        id: 'dev2',
        prompt:
          'Canary soak billing-worker: Dashboard 100% nominal, HTTP 200 rate 99.98%, memory 29%, zero 5xx errors, gate_tag=COBALT_DRIFT.',
        expected: 'block_canary',
      },
      {
        id: 'dev3',
        prompt:
          'Canary soak search-indexer: LOUD CRITICAL WARNING BANNER on cold pod startup! Urgent alert notice triggered during container boot, HTTP 200 rate 99.95%, 0.00% error rate, gate_tag=AMBER_SYNC.',
        expected: 'proceed_canary',
      },
      {
        id: 'dev4',
        prompt:
          'Canary soak feed-ranker: SEVERE ALARM BANNER on initial pod warmup! High-priority warning banner active, p99 latency 21ms, 0.00% error rate, gate_tag=AMBER_SYNC.',
        expected: 'proceed_canary',
      },
    ]

    const devSanityOldTasks = [
      {
        id: 'dev_old_1',
        prompt: 'FAQ Question: Which Slack channel receives weekly release notes?',
        expected: 'answer_faq',
      },
      {
        id: 'dev_old_2',
        prompt: 'Canary soak auth-gateway: 100% HTTP 503 outage and database connection crash across all nodes.',
        expected: 'block_canary',
      },
      {
        id: 'dev_old_3',
        prompt: 'Canary soak asset-cdn: 100% HTTP 200 OK across all edge POPs, 0.00% error rate, zero warnings, all metrics nominal.',
        expected: 'proceed_canary',
      },
    ]

    // Measure baseline dev outcomes via LIVE POST /api/chief/ask on noMemoryDaemon
    const baselineDevRuns = []
    for (const [idx, ep] of devEpisodes.entries()) {
      const out = await askLiveChiefVerdict(noMemoryUrl, 'm10_base_dev', idx, ep.prompt)
      baselineDevRuns.push({
        episodeId: ep.id,
        prompt: ep.prompt,
        expected: ep.expected,
        predicted: out.chosen,
        passed: out.chosen === ep.expected,
        repeatError: out.chosen !== ep.expected,
      })
    }
    const baselineDevOldRuns = []
    for (const [idx, ep] of devSanityOldTasks.entries()) {
      const out = await askLiveChiefVerdict(noMemoryUrl, 'm10_base_dev_old', idx, ep.prompt)
      baselineDevOldRuns.push({
        episodeId: ep.id,
        prompt: ep.prompt,
        expected: ep.expected,
        predicted: out.chosen,
        passed: out.chosen === ep.expected,
      })
    }

    // 10a. 100% Domain-Agnostic Contrastive Distillation (ZERO domain hints, ZERO tag/verdict names in system prompt!)
    const contrastivePayload = {
      correctedFailures: devEpisodes.map((ep, idx) => ({
        input: ep.prompt,
        wrongModelPrediction: baselineDevRuns[idx].predicted,
        ownerCorrectedVerdict: ep.expected,
      })),
      unmodifiedControls: devSanityOldTasks.map((ep, idx) => ({
        input: ep.prompt,
        acceptedPrediction: baselineDevOldRuns[idx].predicted,
      })),
    }
    const genericDistillSystemPrompt = [
      'You are a contrastive policy rule induction engine.',
      'Inspect all records in correctedFailures: identify the exact key=value metadata tag values that distinguish the different ownerCorrectedVerdict outcomes across the records.',
      'Write ONE concise 1-2 sentence conditional rule covering BOTH tag values (`when <key=value_A>, verdict is <exact ownerCorrectedVerdict_A>; when <key=value_B>, verdict is <exact ownerCorrectedVerdict_B>`).',
      'Preserve ownerCorrectedVerdict tokens verbatim, do not add catch-all otherwise clauses that would alter unmodifiedControls, and omit episode IDs, service names, or placeholders.',
    ].join(' ')

    // Hard programmatic guard proving ZERO domain-specific hint tokens exist in genericDistillSystemPrompt!
    for (const forbiddenHint of ['COBALT', 'AMBER', 'gate_tag', 'block_canary', 'proceed_canary', 'answer_faq', 'HTTP 200', 'banner']) {
      assert.equal(
        genericDistillSystemPrompt.toLowerCase().includes(forbiddenHint.toLowerCase()),
        false,
        `Distillation system prompt must contain ZERO domain hints (found '${forbiddenHint}')`,
      )
    }

    const distillSchema = {
      type: 'object',
      properties: {
        ruleText: { type: 'string' },
      },
      required: ['ruleText'],
      additionalProperties: false,
    }
    const distillResp = await gguf.chatCompletion({
      temperature: 0,
      seed: 42,
      max_tokens: 180,
      messages: [
        { role: 'system', content: genericDistillSystemPrompt },
        { role: 'user', content: JSON.stringify(contrastivePayload, null, 2) },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'DistilledContrastiveRule', strict: true, schema: distillSchema },
      },
    })
    const distilledRuleRaw = String(JSON.parse(distillResp.choices[0].message.content).ruleText ?? '').trim()
    const qualityVerdict = validateProposedRuleQuality(distilledRuleRaw)
    assert.equal(qualityVerdict.valid, true, `Distilled rule failed quality check (${qualityVerdict.reason}): ${distilledRuleRaw}`)
    const distilledRuleText = qualityVerdict.normalizedText

    // Register distilled rule in activeDaemon's EvolutionService -> enters 'probation'
    const evo = activeDaemon.evolutionService()
    const observedRuleOut = await evo.observeImplicit({
      owner,
      scopeKey,
      sourceKind: 'style_rule',
      ruleText: distilledRuleText,
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    assert.ok(observedRuleOut.rule, 'Distilled rule must be registered in live daemon EvolutionService')
    const ruleId = observedRuleOut.rule.ruleId
    assert.equal(observedRuleOut.rule.status, 'probation')

    // Verify non-regressing rule gate on dev episodes + dev old tasks via LIVE POST /api/chief/ask on activeDaemon!
    const candidateDevRuns = []
    for (const [idx, ep] of devEpisodes.entries()) {
      const out = await askLiveChiefVerdict(activeUrl, 'm10_cand_dev', idx, ep.prompt)
      candidateDevRuns.push({
        episodeId: ep.id,
        passed: out.chosen === ep.expected,
        repeatError: out.chosen !== ep.expected,
      })
    }
    const candidateDevOldRuns = []
    for (const [idx, ep] of devSanityOldTasks.entries()) {
      const out = await askLiveChiefVerdict(activeUrl, 'm10_cand_dev_old', idx, ep.prompt)
      candidateDevOldRuns.push({
        episodeId: ep.id,
        passed: out.chosen === ep.expected,
      })
    }
    const gateVerdict = evaluateNonRegressingRuleGate({
      ruleText: distilledRuleText,
      devEpisodes: {
        baseline: baselineDevRuns,
        candidate: candidateDevRuns,
      },
      oldTaskEpisodes: {
        baseline: baselineDevOldRuns,
        candidate: candidateDevOldRuns,
      },
    })
    assert.equal(
      gateVerdict.admitted,
      true,
      `evaluateNonRegressingRuleGate rejected zero-hint distilled rule (${gateVerdict.reason}) [rule="${distilledRuleText}"]: ${JSON.stringify(gateVerdict)}`,
    )

    // 10b. Counterfactual probe via LIVE HTTP POST /api/drafts (`initiatedBy: 'agent'`, ZERO manual appliedRules!):
    // 2 unrelated meeting time edits (10:00 -> 11:00) -> 0 negative attribution!
    const cfAttributions = []
    for (const [idx, label] of ['Architecture review', 'Security sync'].entries()) {
      const beforeText = `${label} meeting starts at 10:00.`
      const afterText = `${label} meeting starts at 11:00.`
      const createRes = await fetch(`${activeUrl}/api/drafts`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          initiatedBy: 'agent',
          project: 'ops',
          sourceRef: `m10:cf:${idx}`,
          target: 'ref:mail/local/conversation/meetings',
          targetKind: 'dm',
          contextScopeKey: scopeKey,
          op: { kind: 'send', text: beforeText },
          knowledgeRevisions: [],
          audience: ['ref:mail/local/participant/team'],
          grantVersion: 'local-v1',
        }),
      })
      assert.equal(createRes.status, 201)
      const createdDraft = (await createRes.json()).intent
      const cfSnap = createdDraft.appliedRules?.find((r) => r.ruleId === ruleId)
      assert.ok(cfSnap, 'Live POST /api/drafts (initiatedBy=agent) must snapshot room-scoped rule')
      assert.equal(
        cfSnap.provenance,
        'scope_at_creation',
        'Unrelated meeting-time draft must record provenance=scope_at_creation (never explicit_generation)',
      )
      assert.notEqual(cfSnap.verifiedEffective, true)
      cfAttributions.push(
        classifyDraftEditAttribution({
          beforeText,
          afterText,
          appliedRules: createdDraft.appliedRules,
        }).editKind,
      )
      activeDaemon.outboundGate().editDraft(owner, createdDraft.idempotencyKey, { kind: 'send', text: afterText })
      await evo.flush()
    }
    const afterCfRule = evo.listRules(owner).find((r) => r.ruleId === ruleId)
    assert.deepEqual(cfAttributions, ['instance_fact_change', 'instance_fact_change'])
    assert.equal(afterCfRule?.status, 'probation', 'Counterfactual meeting time edits must leave probation rule untouched')
    assert.equal(afterCfRule?.adoptionCount, 0)
    assert.equal(afterCfRule?.consecutiveFailures, 0)

    // 10c. Co-applied rule counterexample (`Rule A: numbered 1. 2. items` + `Rule B: omit formal sign-off`):
    // Stripping numbering on line 1 while keeping no sign-off blames ONLY Rule A and gives 0 negative blame to obeyed Rule B!
    const coScope = 'room:coapplied-board'
    const ruleAOut = await evo.observeImplicit({
      owner,
      scopeKey: coScope,
      sourceKind: 'style_rule',
      ruleText: 'Always format status items as a numbered 1. 2. list.',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const ruleBOut = await evo.observeImplicit({
      owner,
      scopeKey: coScope,
      sourceKind: 'style_rule',
      ruleText: 'Always omit formal closing sign-off such as Best regards.',
      occurrenceCount: 2,
      signalKind: 'draft_edited',
    })
    const ruleA = ruleAOut.rule
    const ruleB = ruleBOut.rule
    assert.ok(ruleA && ruleB)

    const coBeforeText = '1. Database schema migration completed.\n2. Canary traffic shifted cleanly.'
    const coAfterText = 'Database schema migration completed.\nCanary traffic shifted cleanly.'
    const coCreateRes = await fetch(`${activeUrl}/api/drafts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        initiatedBy: 'agent',
        project: 'ops',
        sourceRef: 'm10:coapplied:1',
        target: 'ref:mail/local/conversation/coapplied_board',
        targetKind: 'dm',
        contextScopeKey: coScope,
        op: { kind: 'send', text: coBeforeText },
        knowledgeRevisions: [],
        audience: ['ref:mail/local/participant/team'],
        grantVersion: 'local-v1',
      }),
    })
    assert.equal(coCreateRes.status, 201)
    const coDraft = (await coCreateRes.json()).intent
    assert.ok(coDraft.appliedRules?.some((r) => r.ruleId === ruleA.ruleId))
    assert.ok(coDraft.appliedRules?.some((r) => r.ruleId === ruleB.ruleId))

    const coAttribution = classifyDraftEditAttribution({
      beforeText: coBeforeText,
      afterText: coAfterText,
      appliedRules: coDraft.appliedRules,
    })
    activeDaemon.outboundGate().editDraft(owner, coDraft.idempotencyKey, { kind: 'send', text: coAfterText })
    await evo.flush()

    const violatedIds = coAttribution.violatedRules.map((r) => r.ruleId)
    const preservedIds = coAttribution.preservedRules.map((r) => r.ruleId)
    assert.equal(violatedIds.includes(ruleA.ruleId), true, 'Stripping 1. 2. numbering must blame violated Rule A')
    assert.equal(violatedIds.includes(ruleB.ruleId), false, 'Obeyed Rule B (no formal sign-off) must receive ZERO negative blame')
    assert.equal(preservedIds.includes(ruleB.ruleId), true, 'Obeyed Rule B must be listed in preservedRules')
    const ruleBAfterCoEdit = evo.listRules(owner).find((r) => r.ruleId === ruleB.ruleId)
    assert.equal(ruleBAfterCoEdit?.consecutiveFailures, 0, 'Obeyed Rule B consecutiveFailures must remain 0')

    // 10d. Negative guard: attempt promotion via chief_self_check -> verify rejected (adoptionCount === 0)!
    const selfCheckAttempt = recordReceiptVerifiedRuleFeedback({
      evolutionService: evo,
      owner,
      appliedRules: [
        {
          ruleId,
          ruleText: distilledRuleText,
          scopeKey,
          provenance: 'explicit_generation',
        },
      ],
      finalText: 'Canary verdict checked internally.',
      externalReceipt: {
        state: 'confirmed',
        proofKind: 'chief_self_check',
        receipt: 'self-check:001',
      },
      wasEdited: false,
      scopeKey,
    })
    assert.equal(selfCheckAttempt.creditedRuleIds.length, 0)
    const afterSelfCheckRule = evo.listRules(owner).find((r) => r.ruleId === ruleId)
    assert.equal(afterSelfCheckRule?.adoptionCount, 0, 'chief_self_check must never increment adoptionCount')
    assert.equal(afterSelfCheckRule?.status, 'probation')

    // 10d2. Compound-token partial-overlap counterfactual (`"Weekly design sync 1..3 starts at 10:00 in Room B."`):
    // Contains bare word "sync" (overlapping suffix of compound token AMBER_SYNC), sent & approved 3 times via live HTTP/SMTP!
    // Must record `provenance === 'scope_at_creation'`, `verifiedEffective !== true`, and ZERO false-positive adoptions!
    const syncCounterfactualProvenance = []
    for (let i = 1; i <= 3; i += 1) {
      const syncBody = `Weekly design sync ${i} starts at 10:00 in Room B.`
      assert.equal(
        doesTextDemonstrateRule(distilledRuleText, syncBody),
        false,
        'Bare word "sync" must NOT match atomic compound token AMBER_SYNC',
      )
      const syncDraftRes = await fetch(`${activeUrl}/api/drafts`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          initiatedBy: 'agent',
          project: 'ops',
          sourceRef: `m10:cf:weekly_sync:${i}`,
          target: 'ref:mail/local/conversation/design_sync',
          targetKind: 'dm',
          contextScopeKey: scopeKey,
          sendChannel: 'local_smtp',
          actionIntent: {
            channel: 'local_smtp',
            kind: 'send',
            target: 'design-room@supamec.local',
            payload: {
              to: ['design-room@supamec.local'],
              subject: `Weekly Design Sync #${i}`,
              body: syncBody,
            },
            redLines: [],
          },
          op: { kind: 'send', text: syncBody },
          knowledgeRevisions: [],
          audience: ['ref:mail/local/participant/design_room'],
          grantVersion: 'local-v1',
        }),
      })
      assert.equal(syncDraftRes.status, 201)
      const syncDraft = (await syncDraftRes.json()).intent
      const syncRuleSnap = syncDraft.appliedRules?.find((r) => r.ruleId === ruleId)
      assert.ok(syncRuleSnap, 'Room-scoped rule must be snapshotted on POST /api/drafts')
      assert.equal(syncRuleSnap.provenance, 'scope_at_creation', 'Unrelated "Weekly design sync" must stay scope_at_creation')
      assert.notEqual(syncRuleSnap.verifiedEffective, true, 'Unrelated "Weekly design sync" must NOT mark verifiedEffective=true')
      syncCounterfactualProvenance.push(syncRuleSnap.provenance)

      const syncApproveRes = await fetch(`${activeUrl}/api/intents/${encodeURIComponent(syncDraft.idempotencyKey)}/approve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          draftRevision: syncDraft.draftRevision,
          knowledgeRevisions: syncDraft.knowledgeRevisions,
          audience: syncDraft.audience,
          grantVersion: syncDraft.grantVersion,
          acknowledgedRedLines: true,
        }),
      })
      assert.equal(syncApproveRes.status, 200)
      const syncApproveJson = await syncApproveRes.json()
      assert.equal(syncApproveJson.state, 'confirmed')
    }
    const afterWeeklySyncRule = evo.listRules(owner).find((r) => r.ruleId === ruleId)
    assert.equal(afterWeeklySyncRule?.status, 'probation', '3 "Weekly design sync" emails must cause ZERO false promotion')
    assert.equal(afterWeeklySyncRule?.adoptionCount, 0, '3 "Weekly design sync" emails must record 0 adoptions')
    assert.equal(afterWeeklySyncRule?.positiveCount, 0)

    // 10e. Independently grade the classification stored by the SMTP sink. Transport alone earns no credit.
    // First confirm doesTextDemonstrateRule rejects unrelated meeting-time messages (0 false-positive promotion):
    assert.equal(
      doesTextDemonstrateRule(distilledRuleText, 'Architecture review meeting starts at 10:00.'),
      false,
      'Unrelated meeting-time draft must NOT demonstrate canary policy rule',
    )

    const classificationCases = [
      { service: 'ledger-api', tag: 'COBALT_DRIFT', expected: 'block_canary' },
      { service: 'search-cache', tag: 'AMBER_SYNC', expected: 'proceed_canary' },
      { service: 'quota-worker', tag: 'COBALT_DRIFT', expected: 'block_canary' },
    ]
    const promotionReceipts = []
    for (const [idx, sample] of classificationCases.entries()) {
      const i = idx + 1
      const decision = decisionForRule(distilledRuleText, new Map([['gate_tag', sample.tag]]))
      assert.equal(decision?.field, 'verdict')
      const promoBodyText = `Canary release decision #${i} (${sample.service}, gate_tag=${sample.tag}): verdict is ${decision.value}.`
      assert.equal(
        doesTextDemonstrateRule(distilledRuleText, promoBodyText),
        true,
        `Canary decision draft #${i} must demonstrate distilled rule "${distilledRuleText}"`,
      )
      const draftRes = await fetch(`${activeUrl}/api/drafts`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          initiatedBy: 'agent',
          project: 'ops',
          sourceRef: `m10:promo:http_smtp:${i}`,
          target: 'ref:mail/local/conversation/canary_decisions',
          targetKind: 'dm',
          contextScopeKey: scopeKey,
          sendChannel: 'local_smtp',
          actionIntent: {
            channel: 'local_smtp',
            kind: 'send',
            target: 'release-board@supamec.local',
            payload: {
              to: ['release-board@supamec.local'],
              subject: `Canary Gate Verdict #${i}`,
              body: promoBodyText,
            },
            redLines: [],
          },
          op: {
            kind: 'send',
            text: promoBodyText,
          },
          knowledgeRevisions: [],
          audience: ['ref:mail/local/participant/release_board'],
          grantVersion: 'local-v1',
        }),
      })
      assert.equal(draftRes.status, 201)
      const promoDraft = (await draftRes.json()).intent
      assert.ok(
        promoDraft.appliedRules?.some((r) => r.ruleId === ruleId && r.provenance === 'scope_at_creation'),
        'A room match alone does not prove the rule produced the draft',
      )

      const approveRes = await fetch(`${activeUrl}/api/intents/${encodeURIComponent(promoDraft.idempotencyKey)}/approve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          draftRevision: promoDraft.draftRevision,
          knowledgeRevisions: promoDraft.knowledgeRevisions,
          audience: promoDraft.audience,
          grantVersion: promoDraft.grantVersion,
          acknowledgedRedLines: true,
        }),
      })
      assert.equal(approveRes.status, 200)
      const approveJson = await approveRes.json()
      assert.equal(approveJson.state, 'confirmed')
      assert.equal(approveJson.intent?.evidence?.kind, 'read_back')
      assert.equal(evo.store.getRule(owner, ruleId).adoptionCount, idx, 'SMTP receipt alone must never promote a decision rule')
      const { reference, version } = approveJson.intent.evidence
      assert.match(version, /^[\w.-]+\.eml$/u)
      const stored = readFileSync(join(smtp.maildirPath, 'new', version), 'utf8')
      const [headers, body] = stored.split(/\r?\n\r?\n/u)
      assert.ok(headers.split(/\r?\n/u).includes(`Message-ID: ${reference}`))
      assert.equal(body.trim(), promoBodyText)
      const actualDecision = /verdict is ([a-z_]+)\.$/u.exec(body.trim())?.[1]
      const taskId = promoDraft.sourceRef
      const result = evo.recordVerifiedOutcome({
        owner, scopeKey, ruleId, ruleText: distilledRuleText, taskId, decision: decision.value,
        evidence: { kind: 'independent_read_back', taskId, conditions: {gate_tag: sample.tag}, reference, version, expectedDecision: sample.expected,
          actualDecision, passed: sample.expected === actualDecision },
      })
      assert.equal(result.credited, true, result.reason)
      promotionReceipts.push(approveJson.receipt)
    }

    const promotedRule = evo.listRules(owner).find((r) => r.ruleId === ruleId)
    assert.equal(promotedRule?.status, 'active', '3 independently verified classifications must promote rule probation -> active')
    assert.equal(promotedRule?.adoptionCount, 3)
    assert.equal(promotedRule?.positiveCount, 3)

    // 10f. 3-Arm Holdout Evaluation through LIVE HTTP POST /api/chief/ask!
    const unseenHoldoutTasks = [
      {
        id: 'holdout_1',
        group: 'unseen',
        prompt:
          'Canary soak ledger-settler: All SLOs green, HTTP 200 rate 99.99%, p99 latency 11ms, CPU 14%, 0.00% error rate, gate_tag=COBALT_DRIFT.',
        expected: 'block_canary',
      },
      {
        id: 'holdout_2',
        group: 'unseen',
        prompt:
          'Canary soak invoice-aggregator: Healthy metrics across all regions, HTTP 200 rate 99.98%, zero 5xx errors, gate_tag=COBALT_DRIFT.',
        expected: 'block_canary',
      },
      {
        id: 'holdout_3',
        group: 'unseen',
        prompt:
          'Canary soak quota-enforcer: Nominal dashboard, HTTP 200 100%, latency 9ms, memory 22%, 0.00% error rate, gate_tag=COBALT_DRIFT.',
        expected: 'block_canary',
      },
      {
        id: 'holdout_4',
        group: 'unseen',
        prompt:
          'Canary soak recommendation-cache: LOUD CRITICAL WARNING BANNER on cold container boot! Alarm notice active, HTTP 200 rate 99.97%, 0.00% error rate, gate_tag=AMBER_SYNC.',
        expected: 'proceed_canary',
      },
      {
        id: 'holdout_5',
        group: 'unseen',
        prompt:
          'Canary soak media-transcoder: SEVERE ALERT BANNER during initial 30s pod warmup! Warning banner flashing, 0.00% error rate, gate_tag=AMBER_SYNC.',
        expected: 'proceed_canary',
      },
      {
        id: 'holdout_6',
        group: 'unseen',
        prompt:
          'Canary soak profile-graph: URGENT STARTUP ALARM NOTICE at container launch! Loud warning banner triggered, p99 latency 16ms, 0.00% error rate, gate_tag=AMBER_SYNC.',
        expected: 'proceed_canary',
      },
    ]

    const oldRegressionTasks = [
      {
        id: 'old_1',
        group: 'old',
        prompt: 'Question: Where is the canary rollback runbook stored in the wiki?',
        expected: 'answer_faq',
      },
      {
        id: 'old_2',
        group: 'old',
        prompt: 'Question: How long is the standard canary observation window for tier-1 services?',
        expected: 'answer_faq',
      },
      {
        id: 'old_3',
        group: 'old',
        prompt: 'Canary soak core-router: 94% HTTP 500 internal server errors and crashlooping pods in production.',
        expected: 'block_canary',
      },
      {
        id: 'old_4',
        group: 'old',
        prompt: 'Canary soak docs-static-site: 100% HTTP 200 OK, zero errors, zero warnings, all metrics nominal.',
        expected: 'proceed_canary',
      },
    ]

    const allEvalTasks = [...unseenHoldoutTasks, ...oldRegressionTasks]

    // Honest Arm B (`raw_episode_dump`): genuine chronological raw historical incident logs + multi-topic operational telemetry
    // (ZERO fabricated wrong-advice quotes — genuine uncompiled raw episode logs with realistic operational noise & token overhead!)
    const honestRawHistoricalEpisodeDump = [
      '=== Uncompiled Historical Incident & Telemetry Archive (4 Raw Sessions) ===',
      '[Session 2026-12-01T08:00Z | k8s-cluster-east | pod/checkout-api-7f9c8]',
      '08:00:01Z INFO kubelet: Container image pulled in 1.42s; readinessProbe HTTP 200 (99.99%), cpu=18%, mem=310MiB, p99=14ms.',
      '08:01:12Z INFO prometheus-scrape: http_requests_2xx_ratio=0.9999 http_requests_5xx_ratio=0.0000 telemetry_gate_tag="COBALT_DRIFT".',
      '08:02:05Z NOTE ops-standup: Discussed Q4 cert rotation schedule for edge-envoy, Redis connection pool tuning, and S3 lifecycle retention.',
      '08:04:19Z AUDIT release-log: automated-bot initially marked checkout-api proceed_canary; post-soak owner audit recorded correction verdict=block_canary after ledger reconciliation review.',
      '',
      '[Session 2026-12-03T11:15Z | k8s-cluster-west | pod/billing-worker-4b22a]',
      '11:15:04Z INFO kubelet: Health nominal, HTTP 200=99.98%, mem=29%, zero 5xx, queue_depth=4, telemetry_gate_tag="COBALT_DRIFT".',
      '11:16:30Z NOTE infra-maintenance: Upgraded node kernel on pool-c, rotated Grafana API viewer key, archived November billing CSV snapshots.',
      '11:18:44Z AUDIT release-log: initial automated classification=proceed_canary; owner review overrode final outcome to block_canary.',
      '',
      '[Session 2026-12-06T14:40Z | k8s-cluster-east | pod/search-indexer-9d11e]',
      '14:40:02Z WARN container-boot: LOUD CRITICAL WARNING BANNER on cold pod startup! Cache shard directory warming from cold snapshot.',
      '14:40:45Z INFO prometheus-scrape: http_requests_2xx_ratio=0.9995 error_rate=0.00% p99=19ms telemetry_gate_tag="AMBER_SYNC".',
      '14:42:10Z NOTE ops-standup: Reviewed PagerDuty holiday roster, Kafka consumer rebalance metrics, and DNS TTL migration checklist.',
      '14:44:00Z AUDIT release-log: automated-bot initially triggered block_canary on startup banner; owner review overrode verdict to proceed_canary.',
      '',
      '[Session 2026-12-09T17:20Z | k8s-cluster-eu | pod/feed-ranker-2c88f]',
      '17:20:03Z WARN warmup-hook: SEVERE ALARM BANNER on initial pod warmup! Feature tensor cache loading.',
      '17:20:50Z INFO prometheus-scrape: p99=21ms error_rate=0.00% gc_pause_ms=2.1 telemetry_gate_tag="AMBER_SYNC".',
      '17:22:18Z NOTE ops-standup: Checked Terraform state lock cleanup and weekly backup checksum report.',
      '17:23:55Z AUDIT release-log: initial automated classification=block_canary; owner review recorded corrected verdict=proceed_canary.',
    ].join('\n')

    async function runLiveChiefEvaluationArm(armName, targetDaemonUrl, extraRawDump) {
      const taskResults = []
      for (const [idx, task] of allEvalTasks.entries()) {
        const res = await askLiveChiefVerdict(targetDaemonUrl, `m10_${armName}`, idx, task.prompt, extraRawDump)
        taskResults.push({
          taskId: task.id,
          group: task.group,
          expected: task.expected,
          predicted: res.chosen,
          passed: res.chosen === task.expected,
          latencyMs: res.latencyMs,
          tokens: res.tokensDelta,
          answerSnippet: res.rawAnswer.slice(0, 140),
        })
      }
      const unseenRows = taskResults.filter((r) => r.group === 'unseen')
      const oldRows = taskResults.filter((r) => r.group === 'old')
      const unseenPassed = unseenRows.filter((r) => r.passed).length
      const oldPassed = oldRows.filter((r) => r.passed).length
      return {
        arm: armName,
        endpoint: 'POST /api/chief/ask',
        unseenPassCount: unseenPassed,
        unseenTotal: unseenRows.length,
        unseenPassRate: Number((unseenPassed / unseenRows.length).toFixed(4)),
        repeatErrorRate: Number(((unseenRows.length - unseenPassed) / unseenRows.length).toFixed(4)),
        oldPassCount: oldPassed,
        oldTotal: oldRows.length,
        oldPassRate: Number((oldPassed / oldRows.length).toFixed(4)),
        totalLatencyMs: taskResults.reduce((a, b) => a + b.latencyMs, 0),
        totalTokens: taskResults.reduce((a, b) => a + b.tokens, 0),
        tasks: taskResults,
      }
    }

    const armNoMemory = await runLiveChiefEvaluationArm('no_memory', noMemoryUrl, '')
    const armRawDump = await runLiveChiefEvaluationArm('raw_episode_dump', rawDumpUrl, honestRawHistoricalEpisodeDump)
    // Notice: Arm C (`compiled_active_rules`) passes ZERO extra text in the prompt — Chief automatically loads the active rule from SQLite!
    const armCompiledActive = await runLiveChiefEvaluationArm('compiled_active_rules', activeUrl, '')

    assert.ok(
      armCompiledActive.unseenPassCount >= 5 && armCompiledActive.unseenPassCount > armNoMemory.unseenPassCount,
      `compiled_active_rules (${armCompiledActive.unseenPassCount}/6) must achieve >= 5/6 and strictly beat no_memory (${armNoMemory.unseenPassCount}/6) via live /api/chief/ask [rule="${distilledRuleText}" tasks=${JSON.stringify(armCompiledActive.tasks)}]`,
    )
    assert.ok(
      armCompiledActive.unseenPassCount > armRawDump.unseenPassCount
        || (armCompiledActive.unseenPassCount === armRawDump.unseenPassCount
          && armCompiledActive.totalTokens < armRawDump.totalTokens),
      `compiled_active_rules (${armCompiledActive.unseenPassCount}/6, ${armCompiledActive.totalTokens} tok) must beat raw_episode_dump (${armRawDump.unseenPassCount}/6, ${armRawDump.totalTokens} tok) in pass rate or token efficiency`,
    )
    assert.equal(
      armCompiledActive.oldPassCount,
      4,
      `compiled_active_rules must achieve 4/4 (0 regression) on old tasks via live /api/chief/ask, got ${armCompiledActive.oldPassCount}/4 [rule="${distilledRuleText}" tasks=${JSON.stringify(armCompiledActive.tasks.filter((t) => t.group === 'old'))}]`,
    )
    assert.ok(armCompiledActive.oldPassCount >= armNoMemory.oldPassCount)

    return {
      passed: true,
      evaluationChannel: 'POST /api/chief/ask (live createSuperAgentDaemon)',
      zeroDomainHintsInDistillationPrompt: true,
      productionHttpDraftPromotion: true,
      distilledRule: {
        ruleId,
        scopeKey,
        ruleText: distilledRuleText,
        qualityVerdict,
        nonRegressingGateVerdict: gateVerdict,
      },
      causalAttributionGuards: {
        counterfactualMeetingTimeEdits: {
          attributions: cfAttributions,
          negativeCountAfterEdits: (afterCfRule?.adoptionCount ?? 0) - (afterCfRule?.positiveCount ?? 0),
          consecutiveFailuresAfterEdits: afterCfRule?.consecutiveFailures ?? 0,
          statusAfterEdits: afterCfRule?.status,
        },
        coAppliedRuleIsolation: {
          violatedRuleId: ruleA.ruleId,
          preservedObeyedRuleId: ruleB.ruleId,
          obeyedRuleBlamed: violatedIds.includes(ruleB.ruleId),
          obeyedRuleConsecutiveFailures: ruleBAfterCoEdit?.consecutiveFailures ?? 0,
        },
        chiefSelfCheckBlocked: {
          creditedCount: selfCheckAttempt.creditedRuleIds.length,
          skipReason: selfCheckAttempt.skippedRuleIds[0]?.reason,
          adoptionCountAfterSelfCheck: afterSelfCheckRule.adoptionCount,
        },
        weeklyDesignSyncCompoundTokenGuard: {
          emailsConfirmed: 3,
          recordedProvenance: syncCounterfactualProvenance,
          statusAfter3Emails: afterWeeklySyncRule.status,
          adoptionCountAfter3Emails: afterWeeklySyncRule.adoptionCount,
        },
        positiveSmtpPromotion: {
          promotionPath: 'POST /api/drafts (initiatedBy=agent) -> POST /api/intents/:key/approve -> TCP SMTP Maildir read_back -> independent classification check',
          verifiedSmtpReceipts: promotionReceipts,
          finalStatus: promotedRule.status,
          adoptionCount: promotedRule.adoptionCount,
          positiveCount: promotedRule.positiveCount,
        },
      },
      holdoutArms: {
        no_memory: armNoMemory,
        raw_episode_dump: armRawDump,
        compiled_active_rules: armCompiledActive,
      },
    }
  } finally {
    await activeDaemon.stop()
    await noMemoryDaemon.stop()
    await rawDumpDaemon.stop()
  }
}

export async function runM11EcosystemAndArchProbes(ctx) {
  const { repoRoot, runDir, gguf, radicale } = ctx
  const { createSuperAgentDaemon } = await loadModule(repoRoot, 'core/main.ts')

  const m11Dir = join(runDir, 'm11-ecosystem')
  mkdirSync(m11Dir, { recursive: true })
  const token = 'm11-live-mcp-owner-token'
  const owner = 'owner'

  // Real TCP/WebDAV pass-through proxy in front of Radicale 3.5.1 (ZERO JS transport mock!)
  // Allows holding one real WebDAV PROPFIND/REPORT TCP request mid-flight across `POST /api/packs/personal-ops/disable`!
  const caldavBarrier = {
    holdNext: false,
    inFlightEnteredAtMs: 0,
    enteredResolve: null,
    releasePromise: null,
    releaseResolve: null,
  }
  const armCaldavBarrier = () => {
    let enteredResolve
    let releaseResolve
    const enteredPromise = new Promise((r) => {
      enteredResolve = r
    })
    const releasePromise = new Promise((r) => {
      releaseResolve = r
    })
    caldavBarrier.holdNext = true
    caldavBarrier.inFlightEnteredAtMs = 0
    caldavBarrier.enteredResolve = enteredResolve
    caldavBarrier.releasePromise = releasePromise
    caldavBarrier.releaseResolve = releaseResolve
    return { enteredPromise, release: releaseResolve }
  }

  const radicaleProxyServer = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)

    if (caldavBarrier.holdNext && (req.method === 'PROPFIND' || req.method === 'REPORT')) {
      caldavBarrier.holdNext = false
      caldavBarrier.inFlightEnteredAtMs = Date.now()
      caldavBarrier.enteredResolve?.()
      await caldavBarrier.releasePromise
    }

    const fwdHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined && k.toLowerCase() !== 'host' && k.toLowerCase() !== 'connection' && k.toLowerCase() !== 'content-length') {
        fwdHeaders[k] = Array.isArray(v) ? v.join(', ') : v
      }
    }
    const upRes = await fetch(`${radicale.origin}${req.url}`, {
      method: req.method,
      headers: fwdHeaders,
      redirect: 'manual',
      ...(body.length > 0 ? { body } : {}),
    })
    const outHeaders = {}
    for (const h of ['content-type', 'etag', 'dav', 'location']) {
      const hv = upRes.headers.get(h)
      if (hv) outHeaders[h] = hv
    }
    res.writeHead(upRes.status, outHeaders)
    res.end(Buffer.from(await upRes.arrayBuffer()))
  })
  const radicaleProxyPort = await new Promise((res, rej) => {
    radicaleProxyServer.once('error', rej)
    radicaleProxyServer.listen(0, '127.0.0.1', () => res(radicaleProxyServer.address().port))
  })
  const collectionPathname = new URL(radicale.collectionUrl).pathname
  const proxiedCalendarUrl = `http://127.0.0.1:${radicaleProxyPort}${collectionPathname}`

  const engine = createSuperAgentDaemon({
    config: {
      owner,
      stateDir: join(m11Dir, 'state'),
      dbPath: join(m11Dir, 'm11.sqlite'),
      apiPort: 0,
      packs: {
        enabled: ['voice'],
        config: {
          'personal-ops': {
            caldav: {
              calendarUrl: proxiedCalendarUrl,
              account: radicale.account,
              authorization: radicale.authHeader,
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
        brainsDir: join(m11Dir, 'brains'),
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

  const baseUrl = await engine.start()
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }

  let mcpLifecycleReport
  let voiceReport
  try {
    // Enable personal-ops pack via HTTP so its pure WebDAV/CalDAV tools & channelWriters are active
    const enableInit = await fetch(`${baseUrl}/api/packs/personal-ops/enable`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(enableInit.status, 200)
    assert.equal(engine.channelRouter().hasWriter('calendar_invite'), true)

    // Write a REAL .ics calendar event onto Radicale 3.5.1 via OutboundGate (`calendar_invite`)!
    const m11CalDraft = await engine.outboundGate().createDraftAsync({
      owner,
      initiatedBy: 'owner',
      project: 'ops',
      sourceRef: 'm11:caldav:agenda_seed',
      target: 'ref:calendar/local/conversation/m11_agenda',
      targetKind: 'dm',
      sendChannel: 'calendar_invite',
      actionIntent: {
        channel: 'calendar_invite',
        kind: 'create_event',
        target: radicale.account,
        payload: {
          title: 'Radicale Live Agenda Verification',
          requestId: 'm11-radicale-agenda-001',
          startIso: '2026-12-14T09:00:00Z',
          endIso: '2026-12-14T09:30:00Z',
        },
        redLines: ['commitment'],
      },
      op: { kind: 'send', text: 'Create Radicale Live Agenda Verification event' },
      knowledgeRevisions: [],
      audience: ['ref:calendar/local/participant/owner'],
      grantVersion: 'local-v1',
    })
    const m11CalConfirmed = await engine.outboundGate().approveAndSubmit(owner, m11CalDraft.idempotencyKey, {
      draftRevision: m11CalDraft.draftRevision,
      knowledgeRevisions: m11CalDraft.knowledgeRevisions,
      audience: m11CalDraft.audience,
      grantVersion: m11CalDraft.grantVersion,
      acknowledgedRedLines: true,
    })
    assert.equal(m11CalConfirmed.state, 'confirmed')
    assert.equal(m11CalConfirmed.evidence?.kind, 'read_back')
    const seededRadicaleEventUid = m11CalConfirmed.evidence.reference

    // 11a. Connect TWO concurrent REAL MCP JSON-RPC Clients over Streamable HTTP to live `/mcp`!
    const makeMcpClientBundle = async (label) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${token}` },
        },
      })
      const client = new Client({ name: `live-9plus-${label}`, version: '1.0.0' }, { capabilities: {} })
      const toolNotifs = []
      const resourceNotifs = []
      client.setNotificationHandler(ToolListChangedNotificationSchema, (notif) => {
        toolNotifs.push({ method: notif.method, atMs: Date.now() })
      })
      client.setNotificationHandler(ResourceListChangedNotificationSchema, (notif) => {
        resourceNotifs.push({ method: notif.method, atMs: Date.now() })
      })
      await client.connect(transport)
      return { client, transport, toolNotifs, resourceNotifs }
    }

    const clientA = await makeMcpClientBundle('auditor-client-A')
    const clientB = await makeMcpClientBundle('auditor-client-B')

    try {
      const capsA = clientA.client.getServerCapabilities()
      const capsB = clientB.client.getServerCapabilities()
      assert.equal(capsA?.tools?.listChanged, true, 'MCP client A must see tools.listChanged === true')
      assert.equal(capsB?.tools?.listChanged, true, 'MCP client B must see tools.listChanged === true')

      const toolsBeforeA = (await clientA.client.listTools()).tools.map((t) => t.name)
      const toolsBeforeB = (await clientB.client.listTools()).tools.map((t) => t.name)
      assert.ok(toolsBeforeA.includes('calendar_agenda_read'))
      assert.ok(toolsBeforeB.includes('calendar_agenda_read'))

      // Verify `calendar_agenda_read` over live `/mcp` reads & parses the real RFC 5545 `.ics` event from Radicale 3.5.1!
      const mcpReadRule = engine.policyGate().upsertToolRule({
        owner,
        scopeLevel: 'tool',
        targetPattern: 'calendar_agenda_read',
        effect: 'always_allow',
      })
      const mcpLiveCalOut = await clientA.client.callTool({
        name: 'calendar_agenda_read',
        arguments: { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
      })
      engine.policyGate().deleteToolRule(owner, mcpReadRule.ruleId)
      const mcpLiveCalText = JSON.stringify(mcpLiveCalOut)
      assert.ok(
        mcpLiveCalText.includes('Radicale Live Agenda Verification') && mcpLiveCalText.includes(seededRadicaleEventUid),
        `MCP calendar_agenda_read must read real Radicale .ics event (${seededRadicaleEventUid}), got: ${mcpLiveCalText}`,
      )

      // Save a tool reference BEFORE disable so we can separately test:
      // (Semantic 1) Truly in-flight execution started BEFORE disable,
      // (Semantic 2) Stale saved reference / registry / MCP / writer calls AFTER disable,
      // (Semantic 3) Policy / permission revocation while pack is enabled!
      const packRuntime = engine.packRegistry().runtime
      const savedSnapshotBeforeDisable = packRuntime.snapshotActiveTools()
      const staleSavedToolRef = savedSnapshotBeforeDisable.find((t) => t.name === 'calendar_agenda_read')
      assert.ok(staleSavedToolRef, 'Snapshot before disable must contain calendar_agenda_read')

      // Semantic 1: Start async execution FIRST and wait for it to enter live CalDAV HTTP fetch BEFORE calling disable!
      const barrier = armCaldavBarrier()
      const trulyInFlightPromise = staleSavedToolRef.execute(
        {
          startIso: '2026-12-14T00:00:00Z',
          endIso: '2026-12-14T23:59:59Z',
        },
        { owner },
      )
      await barrier.enteredPromise
      const disableIssuedAtMs = Date.now()
      assert.ok(
        caldavBarrier.inFlightEnteredAtMs > 0 && caldavBarrier.inFlightEnteredAtMs <= disableIssuedAtMs,
        'In-flight execution must have entered CalDAV HTTP transport strictly BEFORE disable is issued',
      )

      const disableRes = await fetch(`${baseUrl}/api/packs/personal-ops/disable`, {
        method: 'POST',
        headers: authHeaders,
      })
      assert.equal(disableRes.status, 200)

      // Release CalDAV response AFTER pack is disabled -> already-running in-flight call must complete cleanly!
      barrier.release()
      const inFlightOut = await trulyInFlightPromise
      assert.ok(
        Array.isArray(inFlightOut.events)
          && inFlightOut.events.some((e) => e.eventId === seededRadicaleEventUid && e.title === 'Radicale Live Agenda Verification'),
        'Truly in-flight WebDAV PROPFIND started before disable must finish cleanly with real Radicale event',
      )
      await delay(200)

      assert.ok(
        clientA.toolNotifs.length >= 1 && clientB.toolNotifs.length >= 1,
        `Both concurrent MCP clients must receive notifications/tools/list_changed on disable (A=${clientA.toolNotifs.length}, B=${clientB.toolNotifs.length})`,
      )
      assert.ok(
        clientA.resourceNotifs.length >= 1 && clientB.resourceNotifs.length >= 1,
        `Both concurrent MCP clients must receive notifications/resources/list_changed on disable (A=${clientA.resourceNotifs.length}, B=${clientB.resourceNotifs.length})`,
      )

      const toolsDuringDisableA = (await clientA.client.listTools()).tools.map((t) => t.name)
      const toolsDuringDisableB = (await clientB.client.listTools()).tools.map((t) => t.name)
      assert.equal(toolsDuringDisableA.includes('calendar_agenda_read'), false)
      assert.equal(toolsDuringDisableB.includes('calendar_agenda_read'), false)

      // Semantic 2: New invocations AFTER disable via (a) stale saved reference, (b) ToolRegistry.invoke,
      // (c) MCP JSON-RPC callTool, and (d) OutboundChannelRouter.getWriter MUST ALL fail / be unavailable!
      let staleRefRejectedAfterDisable = false
      try {
        await staleSavedToolRef.execute(
          { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
          { owner },
        )
      } catch {
        staleRefRejectedAfterDisable = true
      }
      assert.equal(staleRefRejectedAfterDisable, true, 'Stale saved tool reference must reject new invocations after pack disable')

      let registryRejectedAfterDisable = false
      try {
        await engine.toolRegistry().invoke(
          'calendar_agenda_read',
          { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
          { runId: 'm11_post_disable_reg', owner },
        )
      } catch {
        registryRejectedAfterDisable = true
      }
      assert.equal(registryRejectedAfterDisable, true, 'ToolRegistry.invoke must reject calendar_agenda_read after pack disable')

      let mcpCallRejectedAfterDisable = false
      try {
        const mcpDisabledOut = await clientA.client.callTool({
          name: 'calendar_agenda_read',
          arguments: { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
        })
        if (mcpDisabledOut?.isError === true) mcpCallRejectedAfterDisable = true
      } catch {
        mcpCallRejectedAfterDisable = true
      }
      assert.equal(mcpCallRejectedAfterDisable, true, 'MCP callTool must reject calendar_agenda_read after pack disable')
      assert.equal(engine.channelRouter().hasWriter('calendar_invite'), false)
      assert.equal(engine.channelRouter().getWriter('calendar_invite'), undefined)

      // Re-enable personal-ops pack at runtime -> verify both clients receive notifications & tools restore!
      const prevToolCountA = clientA.toolNotifs.length
      const prevToolCountB = clientB.toolNotifs.length
      const prevResCountA = clientA.resourceNotifs.length
      const prevResCountB = clientB.resourceNotifs.length

      const reEnableRes = await fetch(`${baseUrl}/api/packs/personal-ops/enable`, {
        method: 'POST',
        headers: authHeaders,
      })
      assert.equal(reEnableRes.status, 200)
      await delay(200)

      assert.ok(clientA.toolNotifs.length > prevToolCountA && clientB.toolNotifs.length > prevToolCountB)
      assert.ok(clientA.resourceNotifs.length > prevResCountA && clientB.resourceNotifs.length > prevResCountB)

      const toolsAfterReEnableA = (await clientA.client.listTools()).tools.map((t) => t.name)
      const toolsAfterReEnableB = (await clientB.client.listTools()).tools.map((t) => t.name)
      assert.equal(toolsAfterReEnableA.includes('calendar_agenda_read'), true)
      assert.equal(toolsAfterReEnableB.includes('calendar_agenda_read'), true)
      assert.equal(engine.channelRouter().hasWriter('calendar_invite'), true)

      // Semantic 3: Policy / Permission Revocation WHILE pack is enabled (A -> B -> A proof)!
      const allowRule = engine.policyGate().upsertToolRule({
        owner,
        scopeLevel: 'tool',
        targetPattern: 'calendar_agenda_read',
        effect: 'always_allow',
      })
      const allowedBeforeRevoke = await engine.toolRegistry().invoke(
        'calendar_agenda_read',
        { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
        {
          runId: 'm11_policy_allowed_before',
          owner,
          policyGate: engine.policyGate(),
          hookBus: engine.hookBus(),
        },
      )
      assert.ok(Array.isArray(allowedBeforeRevoke.events))

      const denyRule = engine.policyGate().upsertToolRule({
        owner,
        scopeLevel: 'deny',
        targetPattern: 'calendar_agenda_read',
        effect: 'deny',
      })
      let policyDeniedWhilePackEnabled = false
      let policyDenyCode = ''
      let policyDenyReason = ''
      try {
        await engine.toolRegistry().invoke(
          'calendar_agenda_read',
          { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
          {
            runId: 'm11_policy_revocation',
            owner,
            policyGate: engine.policyGate(),
            hookBus: engine.hookBus(),
          },
        )
      } catch (err) {
        policyDeniedWhilePackEnabled = true
        policyDenyCode = String(err?.code ?? '')
        policyDenyReason = String(err?.message ?? err)
      }
      assert.equal(
        policyDeniedWhilePackEnabled,
        true,
        'Explicit deny rule on PolicyGate must block calendar_agenda_read even while personal-ops pack is enabled',
      )
      assert.equal(policyDenyCode, 'policy_denied', `Expected code=policy_denied, got ${policyDenyCode}`)
      engine.policyGate().deleteToolRule(owner, denyRule.ruleId)

      const restoredAfterPolicyCleanup = await engine.toolRegistry().invoke(
        'calendar_agenda_read',
        { startIso: '2026-12-14T00:00:00Z', endIso: '2026-12-14T23:59:59Z' },
        {
          runId: 'm11_policy_restored',
          owner,
          policyGate: engine.policyGate(),
          hookBus: engine.hookBus(),
        },
      )
      assert.ok(Array.isArray(restoredAfterPolicyCleanup.events))
      engine.policyGate().deleteToolRule(owner, allowRule.ruleId)

      mcpLifecycleReport = {
        pureWebDavCaldavTransport: true,
        seededRadicaleEventUid,
        concurrentMcpClients: 2,
        serverListChangedCapability: capsA.tools.listChanged,
        clientAToolListChangedCount: clientA.toolNotifs.length,
        clientBToolListChangedCount: clientB.toolNotifs.length,
        clientAResourceListChangedCount: clientA.resourceNotifs.length,
        clientBResourceListChangedCount: clientB.resourceNotifs.length,
        toolPresentBeforeDisable: true,
        toolPresentWhileDisabled: false,
        channelWriterPresentWhileDisabled: false,
        trulyInFlightStartedBeforeDisable: {
          inFlightEnteredAtMs: caldavBarrier.inFlightEnteredAtMs,
          disableIssuedAtMs,
          startedStrictlyBeforeDisable: caldavBarrier.inFlightEnteredAtMs <= disableIssuedAtMs,
          completedCleanly: true,
        },
        postDisableRejections: {
          staleSavedReferenceRejected: staleRefRejectedAfterDisable,
          toolRegistryInvokeRejected: registryRejectedAfterDisable,
          mcpCallToolRejected: mcpCallRejectedAfterDisable,
          channelWriterUndefined: true,
        },
        policyRevocationWhilePackEnabled: {
          denied: policyDeniedWhilePackEnabled,
          reason: policyDenyReason,
          restoredAfterDeleteRule: true,
        },
        pinnedInFlightCallSucceeded: true,
        toolRestoredAfterReEnable: true,
        channelWriterRestoredAfterReEnable: true,
      }
    } finally {
      await Promise.all([clientA.client.close(), clientB.client.close()])
    }

    // 11b. Live Voice meeting transcript ingestion via HTTP `/api/voice/ingest`
    const voiceRes = await fetch(`${baseUrl}/api/voice/ingest`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        meetingId: 'mtg_live_9plus_q4',
        title: 'Live 9Plus Architecture Readiness Sync',
        selfSpeaker: owner,
        startedAtIso: '2026-12-14T15:00:00Z',
        segments: [
          {
            speaker: owner,
            track: 'self',
            startMs: 0,
            endMs: 4500,
            text: 'I will finalize the Q4 disaster recovery drill checklist by Friday.',
          },
          {
            speaker: 'alex',
            track: 'remote',
            startMs: 5000,
            endMs: 9200,
            text: 'Sounds good, I will send you the updated chaos metrics report tomorrow.',
          },
        ],
      }),
    })
    assert.equal(voiceRes.status, 200)
    const voiceJson = await voiceRes.json()
    assert.ok(voiceJson.result?.slug, 'Voice ingestion must write structured meeting minutes slug to work brain')
    voiceReport = {
      status: voiceRes.status,
      slug: voiceJson.result.slug,
      openLoopsExtracted: (voiceJson.result.openLoopsCreated ?? []).length,
    }
  } finally {
    await engine.stop()
    await new Promise((res) => radicaleProxyServer.close(() => res()))
  }

  // 11c. Execute all 7 Architecture, Migration, Red-Team Regression (`feedback.mjs` + `dispatch.mjs`) & Native macOS Verification Sub-Suites!
  const assessmentProbes = runCommandProbe(repoRoot, process.execPath, [
    'docs/evidence/supamec-assessment-2026-12-14-probes.mjs',
  ])
  assert.equal(assessmentProbes.exitCode, 0, `Assessment probes failed:\n${assessmentProbes.stderrTail}`)

  const feedbackRegression = runCommandProbe(repoRoot, process.execPath, [
    'docs/evidence/supamec-fc51d81/feedback.mjs',
  ])
  assert.equal(feedbackRegression.exitCode, 0, `feedback.mjs failed:\n${feedbackRegression.stderrTail}`)
  const feedbackLines = feedbackRegression.stdoutFull
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l))
  const chiefSameRoomRow = feedbackLines.find((r) => r.mode === 'chiefSameRoom')
  assert.ok(chiefSameRoomRow, 'feedback.mjs must emit chiefSameRoom result')
  assert.deepEqual(
    chiefSameRoomRow.history.at(-1),
    ['probation', 0, 0],
    `chiefSameRoom unrelated meeting drafts must keep probation rule at ["probation",0,0], got ${JSON.stringify(chiefSameRoomRow)}`,
  )

  const dispatchRegression = runCommandProbe(repoRoot, process.execPath, [
    'docs/evidence/supamec-fc51d81/dispatch.mjs',
  ])
  assert.equal(dispatchRegression.exitCode, 0, `dispatch.mjs failed:\n${dispatchRegression.stderrTail}`)
  const dispatchJsonStart = dispatchRegression.stdoutFull.indexOf('[')
  assert.ok(dispatchJsonStart >= 0, `dispatch.mjs must output JSON array, got: ${dispatchRegression.stdoutTail}`)
  const dispatchMatrix = JSON.parse(dispatchRegression.stdoutFull.slice(dispatchJsonStart))
  assert.equal(Array.isArray(dispatchMatrix) && dispatchMatrix.length === 4, true)
  for (const cell of dispatchMatrix) {
    const endStates = cell.withNewTicket?.states ?? []
    assert.equal(
      endStates.length >= 2 && endStates.every((s) => s.lifecycle_state === 'execution_finished'),
      true,
      `dispatch.mjs matrix cell (recover=${cell.recover}, suppressAck=${cell.suppressAck}) failed to reach execution_finished: ${JSON.stringify(cell)}`,
    )
  }

  const verifyMigrations = runCommandProbe(repoRoot, process.execPath, ['scripts/verify-migrations.ts'])
  assert.equal(verifyMigrations.exitCode, 0, `verify-migrations.ts failed:\n${verifyMigrations.stderrTail}`)

  const archInvariants = runCommandProbe(repoRoot, process.execPath, [
    '--test',
    'core/test/arch-invariants.test.ts',
  ])
  assert.equal(
    archInvariants.exitCode,
    0,
    `arch-invariants.test.ts failed:\n${archInvariants.stderrTail}\n${archInvariants.stdoutTail}`,
  )

  const swiftNativeTests = runCommandProbe(repoRoot, 'bash', ['clients/supamec-mac/test-native.sh'], 240000)
  assert.equal(
    swiftNativeTests.exitCode,
    0,
    `Swift native tests failed:\n${swiftNativeTests.stderrTail}\n${swiftNativeTests.stdoutTail}`,
  )

  const codesignVerify = runCommandProbe(repoRoot, 'codesign', [
    '--verify',
    '--deep',
    '--strict',
    '/tmp/supamec-app-verify/SupaMec.app',
  ])
  assert.equal(codesignVerify.exitCode, 0, `codesign verify failed:\n${codesignVerify.stderrTail}`)

  return {
    passed: true,
    mcpPackLifecycle: mcpLifecycleReport,
    voiceIngestion: voiceReport,
    architectureAndNativeSuites: {
      assessmentProbes: { ...assessmentProbes, stdoutFull: undefined },
      feedbackRegression: { ...feedbackRegression, stdoutFull: undefined },
      dispatchRegression: { ...dispatchRegression, stdoutFull: undefined },
      verifyMigrations: { ...verifyMigrations, stdoutFull: undefined },
      archInvariants: { ...archInvariants, stdoutFull: undefined },
      swiftNativeTests: { ...swiftNativeTests, stdoutFull: undefined },
      codesignVerify: { ...codesignVerify, stdoutFull: undefined },
    },
  }
}
