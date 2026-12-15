import Foundation

extension HarnessCockpitStore {
  // MARK: - Transcript & Diff Review

  public func fetchSessionTranscript(sessionId: String) async -> String? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return nil }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "transcript"])
      let decoded = decodeTranscriptPayload(data, sessionId: cleanSess)
      sessionTranscriptItems[cleanSess] = decoded.items
      sessionTranscripts[cleanSess] = decoded.formatted
      return decoded.formatted
    } catch {
      onAudit?("拉取会话 \(cleanSess) 原始日志失败：\(error.localizedDescription)")
      return nil
    }
  }

  public func decodeTranscriptPayload(_ data: Data, sessionId: String) -> (items: [HarnessTranscriptItem], formatted: String) {
    func parseItems(_ arr: [[String: Any]]) -> [HarnessTranscriptItem] {
      arr.enumerated().map { idx, row in
        let seq = (row["seq"] as? Int) ?? (idx + 1)
        let role = (row["role"] as? String) ?? (row["kind"] as? String) ?? (row["type"] as? String) ?? "assistant"
        let content = (row["content"] as? String)
          ?? (row["text"] as? String)
          ?? (row["summary"] as? String)
          ?? (row["line"] as? String)
          ?? ""
        let rawToolCalls = (row["toolCalls"] as? [[String: Any]]) ?? (row["tool_calls"] as? [[String: Any]]) ?? []
        let toolCalls: [HarnessTranscriptToolCall] = rawToolCalls.enumerated().map { tIdx, tc in
          let tcId = (tc["id"] as? String) ?? "\(sessionId)_\(seq)_tc_\(tIdx)"
          let tcName = (tc["name"] as? String) ?? "tool"
          let argsVal = tc["arguments"] ?? tc["args"]
          let argsSummary: String? = {
            if let s = argsVal as? String { return s }
            if let argsVal, JSONSerialization.isValidJSONObject(argsVal),
               let d = try? JSONSerialization.data(withJSONObject: argsVal),
               let s = String(data: d, encoding: .utf8) {
              return s
            }
            return nil
          }()
          return HarnessTranscriptToolCall(id: tcId, name: tcName, argumentsSummary: argsSummary)
        }
        return HarnessTranscriptItem(
          id: "\(sessionId)#\(seq)#\(idx)",
          seq: seq,
          role: role,
          content: content,
          toolCalls: toolCalls,
          toolCallId: (row["toolCallId"] as? String) ?? (row["tool_call_id"] as? String),
          toolName: (row["toolName"] as? String) ?? (row["tool_name"] as? String),
          isError: (row["isError"] as? Bool) ?? (row["is_error"] as? Bool) ?? false,
          createdAt: (row["createdAt"] as? Int64) ?? (row["created_at"] as? Int64)
        )
      }
    }

    func formatItems(_ items: [HarnessTranscriptItem], checkpoints: [[String: Any]]) -> String {
      var lines: [String] = []
      for item in items {
        let roleLabel: String = {
          if item.role == "tool" {
            let status = item.isError ? "✗" : "✓"
            let name = item.toolName ?? item.toolCallId ?? "tool"
            return "[TOOL \(name) \(status)]"
          }
          return "[\(item.role.uppercased())]"
        }()
        if !item.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          lines.append("\(roleLabel) \(item.content)")
        } else if !item.toolCalls.isEmpty {
          lines.append(roleLabel)
        }
        for tc in item.toolCalls {
          if let args = tc.argumentsSummary, !args.isEmpty {
            lines.append("  ↳ \(tc.name)(\(args))")
          } else {
            lines.append("  ↳ \(tc.name)()")
          }
        }
      }
      for (idx, cp) in checkpoints.enumerated() {
        let label = (cp["summary"] as? String) ?? (cp["reason"] as? String) ?? (cp["kind"] as? String) ?? "checkpoint"
        let seq = (cp["seq"] as? Int) ?? (cp["step"] as? Int) ?? (idx + 1)
        lines.append("[CHECKPOINT #\(seq)] \(label)")
      }
      return lines.joined(separator: "\n")
    }

    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      let checkpoints = (obj["checkpoints"] as? [[String: Any]]) ?? []
      if let arr = obj["transcript"] as? [[String: Any]] {
        let items = parseItems(arr)
        return (items, formatItems(items, checkpoints: checkpoints))
      }
      if let str = (obj["transcript"] as? String) ?? (obj["text"] as? String) ?? (obj["output"] as? String) {
        if let nestedData = str.data(using: .utf8),
           let nestedArr = try? JSONSerialization.jsonObject(with: nestedData) as? [[String: Any]] {
          let items = parseItems(nestedArr)
          return (items, formatItems(items, checkpoints: checkpoints))
        }
        return ([], str)
      }
      if let arr = obj["events"] as? [[String: Any]] {
        let items = parseItems(arr)
        return (items, formatItems(items, checkpoints: checkpoints))
      }
    } else if let directArr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
      let items = parseItems(directArr)
      return (items, formatItems(items, checkpoints: []))
    }
    return ([], String(data: data, encoding: .utf8) ?? "")
  }

  public func fetchSessionDiff(sessionId: String, baseRef: String? = nil) async -> HarnessDiffResponse? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return nil }
    let query = baseRef.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "baseRef", value: $0)] } ?? []
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "diff"], query: query)
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
      let rawFiles = (obj["files"] as? [[String: Any]]) ?? []
      let files = rawFiles.compactMap { f -> HarnessDiffFile? in
        guard let path = f["path"] as? String else { return nil }
        return HarnessDiffFile(
          path: path,
          status: (f["status"] as? String) ?? "modified",
          additions: (f["additions"] as? Int) ?? 0,
          deletions: (f["deletions"] as? Int) ?? 0,
          oldPath: f["oldPath"] as? String
        )
      }
      let res = HarnessDiffResponse(
        sessionId: (obj["sessionId"] as? String) ?? cleanSess,
        runId: (obj["runId"] as? String) ?? "",
        worktreePath: (obj["worktreePath"] as? String) ?? "",
        branch: obj["branch"] as? String,
        baseSha: (obj["baseSha"] as? String) ?? "",
        headSha: (obj["headSha"] as? String) ?? "",
        diffIdentity: (obj["diffIdentity"] as? String) ?? "",
        files: files,
        unifiedDiff: (obj["unifiedDiff"] as? String) ?? (obj["diff"] as? String) ?? ""
      )
      sessionDiffs[cleanSess] = res
      await fetchDiffNotes(sessionId: cleanSess)
      return res
    } catch {
      onAudit?("拉取会话 \(cleanSess) Diff 失败：\(error.localizedDescription)")
      return nil
    }
  }

  public func fetchDiffNotes(sessionId: String) async {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "diff-notes"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let arr = (obj["notes"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) else { return }
      sessionDiffNotes[cleanSess] = arr.compactMap(Self.parseDiffNote)
    } catch {
      onAudit?("拉取 Diff 批注失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func addDiffNote(
    sessionId: String,
    filePath: String,
    startLine: Int,
    endLine: Int,
    body: String,
    diffIdentity: String? = nil
  ) async -> HarnessDiffNote? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanPath.isEmpty, !cleanBody.isEmpty, startLine >= 1, endLine >= startLine, transport.isCoreAPIConfigured else {
      return nil
    }
    var payload: [String: Any] = [
      "filePath": cleanPath,
      "startLine": startLine,
      "endLine": endLine,
      "body": cleanBody,
    ]
    if let diffIdentity, !diffIdentity.isEmpty { payload["diffIdentity"] = diffIdentity }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "diff-notes"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let noteObj = (obj["note"] as? [String: Any]) ?? (obj["noteId"] != nil ? obj : nil),
         let parsed = Self.parseDiffNote(noteObj) {
        var list = sessionDiffNotes[cleanSess] ?? []
        list.append(parsed)
        sessionDiffNotes[cleanSess] = list
        onToast?("已保存行区间批注")
        return parsed
      }
      await fetchDiffNotes(sessionId: cleanSess)
      return sessionDiffNotes[cleanSess]?.last
    } catch {
      onAudit?("添加 Diff 批注失败：\(error.localizedDescription)")
      onToast?("添加批注失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func sendDiffNotes(sessionId: String, noteIds: [String]? = nil) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return false }
    var payload: [String: Any] = [:]
    if let noteIds, !noteIds.isEmpty { payload["noteIds"] = noteIds }
    do {
      _ = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "diff-notes", "send"],
        jsonBody: payload
      )
      await fetchDiffNotes(sessionId: cleanSess)
      onAudit?("已将 Diff 批注回发给会话 \(cleanSess)")
      onToast?("已将批注发送给 Agent 处理")
      return true
    } catch {
      onAudit?("回发 Diff 批注失败：\(error.localizedDescription)")
      onToast?("回发批注失败：\(error.localizedDescription)")
      return false
    }
  }

  private static func parseDiffNote(_ row: [String: Any]) -> HarnessDiffNote? {
    let noteId = (row["noteId"] as? String) ?? (row["note_id"] as? String) ?? (row["id"] as? String) ?? ""
    let sessionId = (row["sessionId"] as? String) ?? (row["session_id"] as? String) ?? ""
    let filePath = (row["filePath"] as? String) ?? (row["file_path"] as? String) ?? ""
    let body = (row["body"] as? String) ?? ""
    guard !noteId.isEmpty, !filePath.isEmpty else { return nil }
    let startLine = (row["startLine"] as? Int) ?? (row["start_line"] as? Int) ?? 1
    let endLine = (row["endLine"] as? Int) ?? (row["end_line"] as? Int) ?? startLine
    return HarnessDiffNote(
      noteId: noteId,
      sessionId: sessionId,
      worktreeId: (row["worktreeId"] as? String) ?? (row["worktree_id"] as? String),
      diffIdentity: (row["diffIdentity"] as? String) ?? (row["diff_identity"] as? String),
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      body: body,
      status: (row["status"] as? String) ?? "pending",
      createdAt: (row["createdAt"] as? Int64) ?? (row["created_at"] as? Int64),
      sentAt: (row["sentAt"] as? Int64) ?? (row["sent_at"] as? Int64)
    )
  }

  // MARK: - Approvals

  public func fetchPendingApprovalsFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "approvals"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      let rawList = (obj["approvals"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) ?? []
      var mapped: [HarnessApprovalEvent] = []
      for row in rawList {
        let approvalId = (row["approvalId"] as? String) ?? (row["approval_id"] as? String) ?? (row["id"] as? String) ?? ""
        guard !approvalId.isEmpty else { continue }
        let runId = (row["runId"] as? String) ?? (row["run_id"] as? String) ?? ""
        let sessionId = (row["sessionId"] as? String) ?? (row["session_id"] as? String)
        let toolName = (row["toolName"] as? String) ?? (row["tool_name"] as? String) ?? (row["tool"] as? String) ?? "tool"
        let reason = (row["reason"] as? String) ?? (row["summary"] as? String) ?? "policy_approval_required"
        let scopeKey = (row["scopeKey"] as? String) ?? (row["scope_key"] as? String)
        let status = (row["status"] as? String) ?? "pending"
        let argsSummary: String? = {
          if let s = (row["argsSummary"] as? String) ?? (row["args_summary"] as? String) { return s }
          if let args = row["args"], JSONSerialization.isValidJSONObject(args),
             let d = try? JSONSerialization.data(withJSONObject: args),
             let s = String(data: d, encoding: .utf8) {
            return String(s.prefix(240))
          }
          return nil
        }()
        let createdMs = (row["createdAt"] as? Int64) ?? (row["created_at"] as? Int64)
        let receivedAt = createdMs.map { Date(timeIntervalSince1970: Double($0) / 1000.0) } ?? Date()
        mapped.append(HarnessApprovalEvent(
          id: approvalId,
          runId: runId,
          sessionId: sessionId,
          toolName: toolName,
          reason: reason,
          argsSummary: argsSummary,
          scopeKey: scopeKey,
          status: status,
          receivedAt: receivedAt
        ))
      }
      pendingApprovals = mapped
    } catch CoreReadError.missing {
      // Optional on older Core builds
    } catch {
      onAudit?("拉取 Harness 待审批列表失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func resolveHarnessApproval(
    approvalId: String,
    decision: HarnessApprovalDecision,
    reason: String? = nil
  ) async -> Bool {
    let cleanId = approvalId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, transport.isCoreAPIConfigured else { return false }
    var payload: [String: Any] = ["decision": decision.rawValue]
    if let cleanReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanReason.isEmpty {
      payload["reason"] = cleanReason
    }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "approvals", cleanId, "resolve"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData),
         !sess.sessionId.isEmpty {
        upsertHarnessSession(sess)
      }
      pendingApprovals.removeAll { $0.id == cleanId }
      onAudit?("已处理 Harness 审批 \(cleanId)：\(decision.rawValue)")
      onToast?("已处理审批（\(decision.label)）")
      return true
    } catch {
      onAudit?("处理 Harness 审批 \(cleanId) 失败：\(error.localizedDescription)")
      onToast?("审批操作失败：\(error.localizedDescription)")
      return false
    }
  }

  // MARK: - Harness Live SSE Stream (/api/harness/runs/:runId/events)

  public func subscribeHarnessEvents(runId: String, lastEventId: String? = nil) {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRun.isEmpty, let client = transport.makeClient() else { return }
    harnessEventStreamTask?.cancel()
    harnessEventStreamRunId = cleanRun
    let resumeId = lastEventId ?? lastHarnessEventId
    harnessEventStreamTask = Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        let (stream, _) = try await client.streamSSE(
          ["api", "harness", "runs", cleanRun, "events"],
          method: "GET",
          lastEventId: resumeId,
          timeout: 120
        )
        for try await ev in stream {
          try Task.checkCancellation()
          await self.handleHarnessSSEEvent(
            eventName: ev.event ?? "",
            eventId: ev.id,
            dataString: ev.data,
            runId: cleanRun
          )
        }
      } catch is CancellationError {
        return
      } catch {
        self.onAudit?("Harness SSE 事件流中断：\(error.localizedDescription)")
      }
      if self.harnessEventStreamRunId == cleanRun {
        self.harnessEventStreamTask = nil
      }
    }
  }

  public func stopHarnessEventStream() {
    harnessEventStreamTask?.cancel()
    harnessEventStreamTask = nil
    harnessEventStreamRunId = nil
  }

  public func handleHarnessSSEEvent(
    eventName: String,
    eventId: String?,
    dataString: String,
    runId: String
  ) async {
    if let eventId, !eventId.isEmpty {
      lastHarnessEventId = eventId
    }
    let obj: [String: Any] = {
      guard let data = dataString.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return [:]
      }
      return parsed
    }()
    let payload = (obj["payload"] as? [String: Any]) ?? obj
    let resolvedEventName: String = {
      let trimmed = eventName.trimmingCharacters(in: .whitespacesAndNewlines)
      if (trimmed.isEmpty || trimmed == "progress" || trimmed == "message" || trimmed == "harness.event"),
         let innerEvent = ((obj["event"] as? String) ?? (obj["kind"] as? String))?.trimmingCharacters(in: .whitespacesAndNewlines),
         !innerEvent.isEmpty {
        return innerEvent
      }
      return trimmed.isEmpty ? ((obj["event"] as? String) ?? (obj["kind"] as? String) ?? "progress") : trimmed
    }()
    let sessionId = (obj["sessionId"] as? String)
      ?? (obj["session_id"] as? String)
      ?? (payload["sessionId"] as? String)
      ?? (payload["session_id"] as? String)
    let eventRunId = (obj["runId"] as? String)
      ?? (obj["run_id"] as? String)
      ?? runId

    func recordLiveEvent(_ summary: String) {
      let item = HarnessLiveEvent(
        id: eventId ?? UUID().uuidString,
        event: resolvedEventName,
        runId: eventRunId,
        sessionId: sessionId,
        summary: summary,
        receivedAt: Date()
      )
      harnessLiveEvents.insert(item, at: 0)
      if harnessLiveEvents.count > 80 {
        harnessLiveEvents = Array(harnessLiveEvents.prefix(80))
      }
    }

    switch resolvedEventName {
    case "session.delta":
      guard let sid = sessionId, !sid.isEmpty else { return }
      let channel = ((payload["channel"] as? String) ?? (obj["channel"] as? String) ?? "text").lowercased()
      let delta = (payload["text"] as? String)
        ?? (payload["delta"] as? String)
        ?? (payload["chunk"] as? String)
        ?? (obj["text"] as? String)
        ?? (obj["delta"] as? String)
        ?? ""
      guard !delta.isEmpty else { return }
      if channel == "reasoning" {
        sessionReasoningBuffers[sid, default: ""] += delta
      } else {
        sessionStreamingBuffers[sid, default: ""] += delta
      }

    case "session.created":
      if let sid = sessionId, !sid.isEmpty {
        sessionStreamingBuffers[sid] = ""
        sessionReasoningBuffers[sid] = ""
      }
      if let sessObj = payload["session"] ?? (payload["sessionId"] != nil || payload["session_id"] != nil ? payload : nil),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let decoded = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(decoded)
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      recordLiveEvent("新会话已创建 (\((payload["role"] as? String) ?? "agent"))")

    case "session.state":
      let newStateRaw = (payload["state"] as? String) ?? (payload["status"] as? String) ?? ""
      if let sid = sessionId, let parsedState = HarnessSessionState(rawValue: newStateRaw),
         let idx = harnessSessions.firstIndex(where: { $0.sessionId == sid }) {
        harnessSessions[idx].state = parsedState
        if let summary = payload["summary"] as? String, !summary.isEmpty { harnessSessions[idx].summary = summary }
        if let blocked = (payload["blockedReason"] as? String) ?? (payload["blocked_reason"] as? String) {
          harnessSessions[idx].blockedReason = blocked
        }
        if let exitCode = (payload["exitCode"] as? Int) ?? (payload["exit_code"] as? Int) {
          harnessSessions[idx].exitCode = exitCode
        }
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      recordLiveEvent((payload["summary"] as? String) ?? (newStateRaw.isEmpty ? "会话状态更新" : "状态 → \(newStateRaw)"))

    case "tool.start":
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? (payload["name"] as? String) ?? "tool"
      recordLiveEvent("开始执行工具 \(toolName)")

    case "tool.end":
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? (payload["name"] as? String) ?? "tool"
      let isError = (payload["isError"] as? Bool) ?? (payload["is_error"] as? Bool) ?? false
      recordLiveEvent("工具 \(toolName) \(isError ? "执行失败" : "完成")")

    case "board.message", "board.posted":
      if let msgObj = payload["message"] ?? ((payload["msgId"] != nil || payload["msg_id"] != nil || payload["messageId"] != nil || payload["message_id"] != nil) ? payload : nil),
         let mData = try? JSONSerialization.data(withJSONObject: msgObj),
         let decoded = try? JSONDecoder().decode(HarnessBoardMessage.self, from: mData) {
        if !harnessBoardMessages.contains(where: { $0.msgId == decoded.msgId }) {
          harnessBoardMessages.append(decoded)
        }
      }
      recordLiveEvent((payload["body"] as? String) ?? "群聊协作板新消息")

    case "task.created", "task.updated":
      if let taskObj = payload["task"] ?? (payload["taskId"] != nil || payload["task_id"] != nil ? payload : nil),
         let tData = try? JSONSerialization.data(withJSONObject: taskObj),
         let decoded = try? JSONDecoder().decode(HarnessTask.self, from: tData) {
        if let idx = harnessTasks.firstIndex(where: { $0.taskId == decoded.taskId }) {
          harnessTasks[idx] = decoded
        } else {
          harnessTasks.append(decoded)
        }
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      recordLiveEvent((payload["title"] as? String) ?? (payload["status"] as? String) ?? "任务状态更新")

    case "run.state":
      let newStateRaw = (payload["state"] as? String) ?? ""
      if let parsed = HarnessRunState(rawValue: newStateRaw),
         let idx = harnessRuns.firstIndex(where: { $0.runId == eventRunId }) {
        harnessRuns[idx].state = parsed
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      recordLiveEvent("Run 状态 → \(newStateRaw.isEmpty ? "updated" : newStateRaw)")

    case "approval.required":
      let approvalId = (payload["approvalId"] as? String)
        ?? (payload["approval_id"] as? String)
        ?? (obj["approvalId"] as? String)
        ?? eventId
        ?? UUID().uuidString
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? "高危操作"
      let reason = (payload["reason"] as? String) ?? (payload["summary"] as? String) ?? "需要人工放行"
      let scopeKey = (payload["scopeKey"] as? String) ?? (payload["scope_key"] as? String)
      let argsSummary: String? = {
        if let s = (payload["argsSummary"] as? String) ?? (payload["args_summary"] as? String) { return s }
        if let args = payload["args"], JSONSerialization.isValidJSONObject(args),
           let d = try? JSONSerialization.data(withJSONObject: args),
           let s = String(data: d, encoding: .utf8) {
          return String(s.prefix(240))
        }
        return nil
      }()
      let approval = HarnessApprovalEvent(
        id: approvalId,
        runId: eventRunId,
        sessionId: sessionId,
        toolName: toolName,
        reason: reason,
        argsSummary: argsSummary,
        scopeKey: scopeKey,
        status: "pending",
        receivedAt: Date()
      )
      pendingApprovals.removeAll { $0.id == approvalId }
      pendingApprovals.insert(approval, at: 0)
      if pendingApprovals.count > 40 { pendingApprovals = Array(pendingApprovals.prefix(40)) }
      recordLiveEvent("待审批：\(toolName) · \(reason)")
      onToast?("需要审批：\(toolName)")

    case "approval.resolved":
      let approvalId = (payload["approvalId"] as? String)
        ?? (payload["approval_id"] as? String)
        ?? (obj["approvalId"] as? String)
        ?? ""
      if !approvalId.isEmpty { pendingApprovals.removeAll { $0.id == approvalId } }
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? "操作"
      let decision = (payload["decision"] as? String) ?? ((payload["approved"] as? Bool) == true ? "approve_once" : "deny")
      recordLiveEvent("审批已处理：\(toolName) → \(decision)")

    case "chief.proactive_turn":
      onProactiveTurnSSE?(resolvedEventName, dataString)
      let text = (payload["text"] as? String) ?? (payload["message"] as? String) ?? ""
      if !text.isEmpty {
        recordLiveEvent("Chief 主动回合：\(String(text.prefix(80)))")
      }

    case "session_updated", "run_updated":
      let summary = (payload["summary"] as? String) ?? (payload["message"] as? String) ?? (payload["text"] as? String) ?? dataString
      recordLiveEvent(summary)
      await refreshHarnessRunDetail(runId: eventRunId)

    default:
      let summary = (payload["summary"] as? String) ?? (payload["message"] as? String) ?? (payload["text"] as? String) ?? dataString
      recordLiveEvent(summary)
    }
  }
}
