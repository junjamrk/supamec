import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

@MainActor
@Test func m8RoutineStrictSchemaIntentCancelMcpCrudApprovalsAndProactiveTurn() async throws {
  let port = 19986
  let context = try SessionFixtures.context(port: port, using: V4MockCoreProtocol.self)
  let store = context.store
  let desk = context.desk

  var mcpList: [[String: Any]] = [
    ["id": "github", "transport": "stdio", "command": "npx", "args": ["-y", "server-github"], "enabled": true, "connected": true, "toolCount": 4, "sensitivityCeiling": "normal", "requiresApproval": true],
  ]
  let run: [String: Any] = [
    "runId": "run_m8", "owner": "fixture", "title": "Review", "goal": "Review changes",
    "state": "running", "maxDepth": 1, "maxChildren": 2, "outboxFrozen": false,
    "budgetTokens": 256, "usedTokens": 0, "createdAt": 1, "updatedAt": 2,
  ]
  let session: [String: Any] = [
    "sessionId": "hs_m8", "runId": "run_m8", "agentSpecId": "spec_mr_rev", "kind": "worker",
    "depth": 0, "runtimeId": "local:fixture", "model": "fixture", "providerCeiling": "normal",
    "role": "reviewer", "workspaceMode": "inherit", "cwd": "/fixture", "sandboxTier": "seatbelt_ro",
    "bootEpoch": "fixture", "taintTags": [], "maxSensitivity": "normal", "autonomy": "ask",
    "budgetTokens": 256, "usedTokens": 0, "state": "waiting", "createdAt": 1, "updatedAt": 2,
  ]
  var approvalsList: [[String: Any]] = ["git_push", "read_doc"].enumerated().map { index, tool in
    ["approvalId": "appr_m8_\(index + 1)", "runId": "run_m8", "sessionId": "hs_m8", "owner": "fixture",
     "toolName": tool, "reason": "Requires owner approval", "args": [:], "source": "acp",
     "status": "pending", "createdAt": index + 1]
  }

  V4MockCoreProtocol.install(port: port) { method, path, _, json in
    switch (method, path) {
    case ("POST", "/api/routines"):
      return V4MockCoreProtocol.json(200, [
        "routine": [
          "routineId": "rt_m8_1",
          "title": json?["title"] as? String ?? "Daily Check",
          "kind": json?["kind"] as? String ?? "cron",
          "scheduleExpr": json?["scheduleExpr"] as? String ?? "0 9 * * 1-5",
          "agentSpecId": json?["agentSpecId"] as? String ?? "spec_mr_rev",
          "state": "active",
          "match": ["prompt": json?["prompt"] as? String ?? ""],
        ],
      ])
    case ("GET", "/api/routines"):
      return V4MockCoreProtocol.json(200, [
        "items": [[
          "routineId": "rt_m8_1",
          "title": "Morning PR Summary",
          "kind": "cron",
          "scheduleExpr": "0 9 * * 1-5",
          "agentSpecId": "spec_mr_rev",
          "state": "active",
          "match": ["prompt": "Summarize open PRs"],
        ]],
      ])
    case ("POST", "/api/intents/ik_cancel_1/cancel"):
      return V4MockCoreProtocol.json(200, [
        "intent": ["idempotencyKey": "ik_cancel_1", "state": "rejected"],
        "state": "rejected",
      ])
    case ("POST", "/api/intents/ik_cancel_fail/cancel"):
      return V4MockCoreProtocol.json(409, ["error": "already sent"])
    case ("GET", "/api/mcp/servers"):
      return V4MockCoreProtocol.json(200, ["servers": mcpList])
    case ("POST", "/api/mcp/servers"):
      if let id = json?["id"] as? String {
        mcpList.removeAll { ($0["id"] as? String) == id }
        mcpList.append([
          "id": id,
          "transport": json?["transport"] as? String ?? "streamable-http",
          "url": json?["url"] as? String ?? "",
          "enabled": true,
          "connected": true,
          "toolCount": 2,
          "sensitivityCeiling": json?["sensitivityCeiling"] as? String ?? "normal",
          "requiresApproval": json?["requiresApproval"] as? Bool ?? true,
        ])
      }
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("DELETE", "/api/mcp/servers/lark-docs"):
      mcpList.removeAll { ($0["id"] as? String) == "lark-docs" }
      return V4MockCoreProtocol.json(200, ["deleted": true])
    case ("GET", "/api/sessions"):
      return V4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
    case ("GET", "/api/harness/runs/run_m8"):
      return V4MockCoreProtocol.json(200, [
        "run": run, "sessions": [session], "board_messages": [], "shared_tasks": [], "tasks": [],
      ])
    case ("GET", "/api/harness/approvals"):
      return V4MockCoreProtocol.json(200, ["approvals": approvalsList])
    case ("POST", "/api/harness/approvals/appr_m8_1/resolve"),
         ("POST", "/api/harness/approvals/appr_m8_2/resolve"):
      let once = path.hasSuffix("/appr_m8_1/resolve")
      let id = once ? "appr_m8_1" : "appr_m8_2"
      approvalsList.removeAll { ($0["approvalId"] as? String) == id }
      return V4MockCoreProtocol.json(200, [
        "approvalId": id, "decision": once ? "approve_once" : "always_allow_rule",
        "approved": true, "session": session,
      ])
    case ("POST", "/api/voice/ingest"):
      return V4MockCoreProtocol.json(200, ["result": ["slug": "voice-2026-12-07"]])
    case ("GET", "/api/events"):
      let sse = [
        "id: 101",
        "event: chief.proactive_turn",
        #"data: {"sessionId":"cs_1","runId":"run_m8","owner":"fixture","answer":"SSE /api/events 主动提醒：MR!18 需要复核。","wakeups":1}"#,
        "",
        "id: 102",
        "event: harness.event",
        #"data: {"seq":1,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.required","taintTags":[],"payload":{"approvalId":"appr_sse_1","toolName":"shell","reason":"Need test approval"},"artifactSha256":null,"createdAt":1700000123000}"#,
        "",
        "id: 103",
        "event: harness.event",
        #"data: {"seq":2,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.resolved","taintTags":[],"payload":{"approvalId":"appr_sse_1","toolName":"shell","decision":"approve_once"},"artifactSha256":null,"createdAt":1700000124000}"#,
        "",
      ].joined(separator: "\n")
      return V4MockCoreProtocol.MockReply(status: 200, contentType: "text/event-stream", body: Data(sse.utf8))
    default:
      return V4MockCoreProtocol.json(200, ["ok": true])
    }
  }

  // 1) createRoutineAsync uses strict schema { title, kind, scheduleExpr, prompt, agentSpecId }
  store.harness.specs = [
    SuperAgentSpec(id: "spec_mr_rev", name: "mr-reviewer", defaultRuntimeId: "local:claude", role: "reviewer"),
  ]
  let routineOk = await store.harness.createRoutineAsync(
    name: "Morning PR Summary",
    triggerKind: .schedule,
    triggerLabel: "0 9 * * 1-5",
    runtimeId: "local:claude",
    instruction: "Summarize open PRs"
  )
  #expect(routineOk)
  let routineCall = try #require(V4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/routines" })
  let routineBody = try #require(routineCall.bodyJSON)
  #expect((routineBody["title"] as? String) == "Morning PR Summary")
  #expect((routineBody["kind"] as? String) == "cron")
  #expect((routineBody["scheduleExpr"] as? String) == "0 9 * * 1-5")
  #expect((routineBody["prompt"] as? String) == "Summarize open PRs")
  #expect((routineBody["agentSpecId"] as? String) == "spec_mr_rev")
  #expect(routineBody["name"] == nil)
  #expect(routineBody["triggerKind"] == nil)
  #expect(routineBody["instruction"] == nil)
  #expect(store.harness.routines.first?.name == "Morning PR Summary")
  #expect(store.harness.routines.first?.triggerLabel == "0 9 * * 1-5")

  // 2) presentOutboundUndoToast cancel -> POST /api/intents/:key/cancel
  desk.presentOutboundUndoToast(idempotencyKey: "ik_cancel_1", text: "Auto-60s")
  desk.cancelUndo(runCancel: true)
  for _ in 0..<25 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.path == "/api/intents/ik_cancel_1/cancel" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/intents/ik_cancel_1/cancel" })
  #expect(await desk.cancelOutboundIntent(idempotencyKey: "ik_cancel_fail") == false)
  #expect(desk.errorMessage?.isEmpty == false)

  // 3) MCP Servers CRUD
  await store.policy.fetchMcpServersFromCore()
  #expect(store.policy.mcpServers.map(\.id) == ["github"])
  #expect(await store.policy.upsertMcpServer(
    id: "lark-docs",
    transport: "streamable-http",
    sensitivityCeiling: "normal",
    requiresApproval: true,
    url: "https://mcp.internal.example/lark",
    bearerToken: "tok_secret"
  ))
  #expect(store.policy.mcpServers.contains { $0.id == "lark-docs" })
  #expect(await store.policy.deleteMcpServer(id: "lark-docs"))
  #expect(!store.policy.mcpServers.contains { $0.id == "lark-docs" })

  // 4) Harness approvals & privacy mask check
  await context.refresh()
  let scope = NativeHarnessScope(context: context, connection: SessionConnection(context, owner: "fixture"),
                                 target: .chief("chief"))
  await store.harness.fetchPendingApprovalsFromCore()
  #expect(store.harness.pendingApprovals.count == 2)
  let review = try await scope.load()
  let once = try #require(review.approvals.first { $0.item.approvalId == "appr_m8_1" })
  let always = try #require(review.approvals.first { $0.item.approvalId == "appr_m8_2" })
  let action = NativeHarnessReview.Action.resolve(once, .init(decision: .approveOnce))
  desk.privacyMasked = true
  await #expect(throws: CoreError.identityChanged) { try await scope.perform(action) }
  #expect(!V4MockCoreProtocol.calls(port: port).contains { $0.path.hasSuffix("/resolve") })
  desk.privacyMasked = false
  let firstResult = try await scope.perform(action)
  #expect(firstResult == "rtui_approved_once")
  #expect(store.harness.pendingApprovals.map(\.id) == ["appr_m8_2"])
  let secondResult = try await scope.perform(.resolve(always, .init(decision: .alwaysAllowRule, reason: "owner_rule")))
  #expect(secondResult == "rtui_always_allowed")
  #expect(store.harness.pendingApprovals.isEmpty)
  let resolve1 = try #require(V4MockCoreProtocol.calls(port: port).first { $0.path == "/api/harness/approvals/appr_m8_1/resolve" })
  #expect((resolve1.bodyJSON?["decision"] as? String) == "approve_once")
  #expect(resolve1.bodyJSON?["scopeKey"] == nil)
  let resolve2 = try #require(V4MockCoreProtocol.calls(port: port).first { $0.path == "/api/harness/approvals/appr_m8_2/resolve" })
  #expect((resolve2.bodyJSON?["decision"] as? String) == "always_allow_rule")
  #expect((resolve2.bodyJSON?["reason"] as? String) == "owner_rule")
  #expect(resolve2.bodyJSON?["scopeKey"] == nil)

  // 5) chief.proactive_turn & wrapped harness.event SSE handling via /api/events + DeskStore
  store.voice.startCoreEvents()
  for _ in 0..<40 {
    if store.voice.lastCoreEventId == "103" && !store.chief.proactiveTurns.isEmpty { break }
    try await Task.sleep(nanoseconds: 25_000_000)
  }
  store.voice.stopCoreEvents()
  #expect(store.voice.lastCoreEventId == "103")
  #expect(store.chief.proactiveTurns.contains { $0.text.contains("MR!18") })
  #expect(!store.harness.pendingApprovals.contains { $0.id == "appr_sse_1" })

  await store.voice.handleCoreSSEEvent(
    eventName: "harness.event",
    eventId: "104",
    dataString: #"{"seq":3,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.required","taintTags":[],"payload":{"approvalId":"appr_sse_2","toolName":"git_push","reason":"Push approval"}}"#
  )
  #expect(store.harness.pendingApprovals.contains { $0.id == "appr_sse_2" && $0.toolName == "git_push" })

  await store.harness.handleHarnessSSEEvent(
    eventName: "chief.proactive_turn",
    eventId: "30",
    dataString: #"{"turnId":"pt_1","text":"检测到 MR!17 CI 已通过，建议推进审批。","reason":"ci_passed","episodeId":"ep_1"}"#,
    runId: "run_m8"
  )
  #expect(store.chief.proactiveTurns.first?.id == "pt_1")
  #expect(store.chief.proactiveTurns.first?.text.contains("MR!17") == true)

  store.chief.markRead()
  #expect(!store.chief.unread)
  let proactive = #"{"turnId":"pt_2","text":"小林回复了新版报表链接，请核对。","stream":"feishu"}"#
  desk.handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: proactive)
  #expect(store.chief.messages.last?.id == "pt_2")
  #expect(store.chief.messages.last?.ref == "feishu")
  #expect(store.chief.proactiveTurns.first?.id == "pt_2")
  #expect(store.chief.unread)
  store.chief.markRead()
  desk.handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: proactive)
  #expect(store.chief.messages.filter { $0.id == "pt_2" }.count == 1)
  #expect(!store.chief.unread)

  // 6) AgentSpec enabled parity + mcpServers / triggers parsing & formatting + normalizedAutonomy mapping
  let decodedDisabled = try JSONDecoder().decode(
    SuperAgentSpec.self,
    from: Data(#"{"specId":"spec_dis","name":"disabled-agent","role":"reviewer","runtimeId":"local:claude","enabled":false}"#.utf8)
  )
  #expect(decodedDisabled.enabled == false)
  let decodedDefaultEnabled = try JSONDecoder().decode(
    SuperAgentSpec.self,
    from: Data(#"{"specId":"spec_def","name":"default-agent","role":"reviewer","runtimeId":"local:claude"}"#.utf8)
  )
  #expect(decodedDefaultEnabled.enabled == true)
  #expect(await store.harness.syncSpecToCore(decodedDisabled, isUpdate: false))
  let specCreateCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "POST" && $0.path == "/api/harness/specs" })
  #expect((specCreateCall.bodyJSON?["enabled"] as? Bool) == false)

  #expect(store.harness.createSpec(decodedDisabled))
  #expect(store.harness.specs.first(where: { $0.id == "spec_dis" })?.enabled == false)
  var updatedDisabled = decodedDisabled
  updatedDisabled.enabled = false
  #expect(store.harness.saveSpec(updatedDisabled))
  #expect(store.harness.specs.first(where: { $0.id == "spec_dis" })?.enabled == false)
  for _ in 0..<30 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_dis" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  let specPatchCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_dis" })
  #expect((specPatchCall.bodyJSON?["enabled"] as? Bool) == false)

  let parsedMcps = HarnessCockpitStore.parseMcpServersInput(#"[{"name":"github","transport":"stdio"}]"#)
  #expect(parsedMcps.count == 1)
  let simpleMcps = HarnessCockpitStore.parseMcpServersInput("github, lark", preserving: parsedMcps)
  #expect(simpleMcps.count == 2)
  #expect(HarnessCockpitStore.formatMcpServersInput([.string("github"), .string("lark")]) == "github, lark")
  let parsedTriggers = HarnessCockpitStore.parseTriggersInput("cron:0 9 * * 1-5, event:voice.transcript.ready")
  #expect(parsedTriggers.count == 2)
  #expect(HarnessCockpitStore.formatTriggersInput(parsedTriggers) == "cron:0 9 * * 1-5, event:voice.transcript.ready")
  #expect(SuperAgentSpec.normalizedAutonomy("auto_60s") == "auto_undo")

  // 7) Voice ingest canonical schema & VoiceCaptureHook -> chunk -> transcript forwarding
  let voiceHook = NoopProcessTapCaptureHook(availability: .available(osVersion: "14.2.0"))
  store.voice.configureVoiceCaptureHook(voiceHook)
  store.voice.setVoiceCaptureConsent(systemAudioOptIn: true)
  #expect(await store.voice.startVoiceCapture(
    configuration: ProcessTapConfiguration(targetProcessIDs: [42]),
    meetingId: "mtg_tap_1",
    title: "Weekly Sync",
    speaker: "owner",
    transcriber: { chunk in
      String(data: chunk.pcmData, encoding: .utf8)
    }
  ))
  #expect(store.voice.voiceCaptureActive == true)
  #expect(voiceHook.startCount == 1)
  voiceHook.emitChunk(AudioCaptureChunk(pcmData: Data("I will follow up on PR 17.".utf8), timestampMs: 1700000200000))
  for _ in 0..<30 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.method == "POST" && $0.path == "/api/voice/ingest" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  await store.voice.stopVoiceCapture()
  #expect(store.voice.voiceCaptureActive == false)
  #expect(voiceHook.stopCount == 1)
  #expect(store.voice.voiceCapturedChunkCount >= 1)

  let liveVoiceCall = try #require(V4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/voice/ingest" })
  #expect((liveVoiceCall.bodyJSON?["meetingId"] as? String) == "mtg_tap_1")
  #expect((liveVoiceCall.bodyJSON?["title"] as? String) == "Weekly Sync")
  let liveSegments = try #require(liveVoiceCall.bodyJSON?["segments"] as? [[String: Any]])
  #expect(liveSegments.count == 1)
  #expect((liveSegments[0]["text"] as? String) == "I will follow up on PR 17.")
  #expect((liveSegments[0]["speaker"] as? String) == "owner")
  #expect((liveSegments[0]["startMs"] as? Int64) == 1700000200000)

  #expect(await store.voice.ingestVoiceTranscript("I will send the PR link today.", meetingId: "mtg_m8", title: "Release Check", speaker: "owner", source: "macos_coreaudio_tap", timestamp: 1700000123000))
  let voiceCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "POST" && $0.path == "/api/voice/ingest" })
  #expect((voiceCall.bodyJSON?["meetingId"] as? String) == "mtg_m8")
  #expect((voiceCall.bodyJSON?["title"] as? String) == "Release Check")
  #expect((voiceCall.bodyJSON?["source"] as? String) == "macos_coreaudio_tap")
  let segments = try #require(voiceCall.bodyJSON?["segments"] as? [[String: Any]])
  #expect(segments.count == 1)
  #expect((segments[0]["text"] as? String) == "I will send the PR link today.")
  #expect((segments[0]["speaker"] as? String) == "owner")
  #expect((segments[0]["startMs"] as? Int64) == 1700000123000)
}
