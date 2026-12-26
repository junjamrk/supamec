import Foundation
import SupaMecAPI

extension HarnessCockpitStore {
  // MARK: - Approvals

  public func fetchPendingApprovalsFromCore() async {
    guard let client = transport.client else { return }
    let connection = transport.configurationID
    do {
      let items = try await client.send(CoreAPI.listHarnessApprovals()).approvals
      guard !Task.isCancelled, connection == transport.configurationID else { return }
      pendingApprovals = items.filter { $0.status == .pending }.map { item in
        let summary = (try? CoreJSON.encode(item.args)).map { String(String(decoding: $0, as: UTF8.self).prefix(240)) }
        return HarnessApprovalEvent(
          id: item.approvalId, runId: item.runId, sessionId: item.sessionId, toolName: item.toolName,
          reason: item.reason, argsSummary: summary, scopeKey: nil, status: item.status.rawValue,
          receivedAt: Date(timeIntervalSince1970: Double(item.createdAt) / 1000)
        )
      }
    } catch CoreError.missing {
      // Optional on older Core builds
    } catch {
      onAudit?("拉取 Harness 待审批列表失败：\(error.localizedDescription)")
    }
  }

  func updateReviewedSession(_ session: SupaMecAPI.HarnessSession) {
    guard let current = harnessSessions.first(where: { $0.sessionId == session.sessionId }),
          current.runId == session.runId, current.updatedAt <= session.updatedAt,
          let updated = try? CoreJSON.decode(HarnessSession.self, from: CoreJSON.encode(session)),
          updated != current else { return }
    upsertHarnessSession(updated)
  }

  // MARK: - Harness Live SSE Stream (/api/harness/runs/:runId/events)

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

    switch resolvedEventName {
    case "session.created":
      if let sessObj = payload["session"] ?? (payload["sessionId"] != nil || payload["session_id"] != nil ? payload : nil),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let decoded = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(decoded)
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }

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

    case "run.state":
      let newStateRaw = (payload["state"] as? String) ?? ""
      if let parsed = HarnessRunState(rawValue: newStateRaw),
         let idx = harnessRuns.firstIndex(where: { $0.runId == eventRunId }) {
        harnessRuns[idx].state = parsed
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }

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
      onToast?("需要审批：\(toolName)")

    case "approval.resolved":
      let approvalId = (payload["approvalId"] as? String)
        ?? (payload["approval_id"] as? String)
        ?? (obj["approvalId"] as? String)
        ?? ""
      if !approvalId.isEmpty { pendingApprovals.removeAll { $0.id == approvalId } }

    case "chief.proactive_turn":
      onProactiveTurnSSE?(resolvedEventName, dataString)

    case "session_updated", "run_updated":
      await refreshHarnessRunDetail(runId: eventRunId)

    default:
      break
    }
  }
}
