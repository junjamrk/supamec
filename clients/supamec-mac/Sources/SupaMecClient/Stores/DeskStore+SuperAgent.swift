import AppKit
import Combine
import CryptoKit
import Foundation
import SupaMecAPI
import SwiftUI

extension DeskStore {
  func dispatch(worker: DeskWorker, episodeId: String, episodeTitle: String) {
    let rev = overlay.contextRevs[episodeId] ?? 1
    let jobId = "job_\(worker.rawValue)_\(UUID().uuidString.prefix(8).lowercased())"
    overlay.staleReasons.removeValue(forKey: episodeId)
    overlay.jobs[episodeId] = DeskWorkerJob(
      id: jobId, worker: worker, episodeId: episodeId, status: .running,
      summary: "\(worker.name) 正在只读备料（rev.\(rev)）…", bullets: [], boundRev: rev, startedAt: Date()
    )
    var logs = overlay.agentLogs[worker] ?? []
    logs.insert(DeskAgentLog(
      id: jobId, at: Date(), episodeId: episodeId, episodeTitle: episodeTitle, status: .running,
      title: "处理中：\(episodeTitle)", detail: "绑定上下文 rev.\(rev) · 只读备料，不执行外发。", boundRev: rev
    ), at: 0)
    overlay.agentLogs[worker] = logs
    reproject()

    guard isDemoMode else {
      Task { @MainActor [weak self] in
        guard let self else { return }
        if let sa = self.inbox?.loadedSuperAgent, sa.harness.transport.isCoreAPIConfigured {
          let run = await sa.harness.createHarnessRun(
            title: episodeTitle,
            goal: "只读核查并起草：\(episodeTitle)",
            originRef: episodeId
          )
          if let run,
             let matchedSpec = sa.harness.specs.first(where: { ($0.defaultRuntimeId ?? "").contains(worker.rawValue) }) ?? sa.harness.specs.first {
            let rtId = matchedSpec.defaultRuntimeId ?? "local:\(worker.rawValue)"
            _ = await sa.harness.addAgentToBoard(
              runId: run.runId,
              specId: matchedSpec.id,
              runtimeId: rtId,
              prompt: "围绕事态「\(episodeTitle)」进行只读备料（rev.\(rev)）并产出核对建议。"
            )
          }
          if var current = self.overlay.jobs[episodeId], current.id == jobId {
            current.status = run != nil ? .done : .stale
            current.summary = run != nil ? "已派发至 Core Harness Run \(run!.runId)" : "Core Harness 不可用，请检查连接后重试"
            current.finishedAt = Date()
            self.overlay.jobs[episodeId] = current
            self.reproject()
          }
        } else if var current = self.overlay.jobs[episodeId], current.id == jobId {
          current.status = .stale
          current.summary = "本机 Core 未连接，无法派发真实 Agent 任务"
          current.finishedAt = Date()
          self.overlay.jobs[episodeId] = current
          self.reproject()
        }
      }
      return
    }

    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_050_000_000)
      guard let self, var current = self.overlay.jobs[episodeId], current.id == jobId else { return }
      let latestRev = self.overlay.contextRevs[episodeId] ?? 1
      let isStale = latestRev != rev
      let ep = self.episodes.first { $0.id == episodeId }
      let short = (ep?.title ?? episodeTitle).components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? episodeTitle
      let (summary, bullets): (String, [String])
      switch worker {
      case .codex:
        summary = "已预审 \(short)（--demo）：核心逻辑通过，建议补 1 条边界断言"
        bullets = [
          "绑定真实 Core 义务：\(ep?.primary.id.prefix(12) ?? "")（rev.\(rev)）",
          "核验来源：\(ep?.systemOfRecord ?? "codebase-mr") · Demo Worker",
          "建议：在 timeout 分支补一条最大重试上限断言后再点 Approve",
        ]
      case .claude:
        summary = rev > 1 ? "已按最新消息（rev.\(rev)）重新预核完成：核心指标口径一致" : "已归并预核 \(ep?.mergedCount ?? 1) 条会话请求：整理好合并追问草稿"
        bullets = rev > 1
          ? ["纳入最新变更 rev.\(rev)", "对比口径无异常，草稿已自动解锁可签发"]
          : ["归并真实义务 \(ep?.mergedCount ?? 1) 条，避免重复刷屏", ep?.knowledge.map { "已对齐签名约定「\($0.id)」\($0.hoursLabel) 小时 (v\($0.revision))" } ?? "未绑定额外文档时限"]
      case .manus:
        summary = "已整理 \(short) 前置检查清单（不代点审批）"
        bullets = ["当前义务数：\(ep?.mergedCount ?? 1)", ep?.blockedBy.map { "已关联条件 Watch：等待「\($0.title)」完结" } ?? "可在空间画布将其设为 MR 的条件 Watch"]
      }
      current.status = isStale ? .stale : .done
      current.summary = summary
      current.bullets = bullets
      current.finishedAt = Date()
      self.overlay.jobs[episodeId] = current
      if !isStale {
        self.overlay.customDrafts.removeValue(forKey: episodeId)
        self.overlay.feedback[episodeId] = "\(worker.name) 只读备料完成，已自动用产物更新草稿（尚未外发）。"
      }
      if var list = self.overlay.agentLogs[worker], let idx = list.firstIndex(where: { $0.id == jobId }) {
        list[idx].status = current.status
        list[idx].title = "\(isStale ? "已过期" : "已完成")：\(episodeTitle)"
        list[idx].detail = summary
        self.overlay.agentLogs[worker] = list
      }
      self.reproject()
    }
  }

  func runBatchPrep() {
    for item in currentStrategy.batchIds {
      dispatch(worker: item.worker, episodeId: item.id, episodeTitle: item.title)
    }
  }

  func setCustomDraft(_ text: String?, for episodeId: String, feedback: String? = nil) {
    if let text { overlay.customDrafts[episodeId] = text }
    else { overlay.customDrafts.removeValue(forKey: episodeId) }
    if let feedback { overlay.feedback[episodeId] = feedback }
    else if text == nil { overlay.feedback.removeValue(forKey: episodeId) }
    reproject()
  }

  func addWatch(from: String, to: String, kind: DeskEdge.Kind = .watch) {
    guard from != to else { return }
    overlay.watchLinks.removeAll { $0.from == from && $0.to == to }
    let label = kind == .watch ? "Watch · 前置完结后唤醒" : "已确认 · 同属发布窗"
    overlay.watchLinks.append(DeskEdge(id: "wl_\(UUID().uuidString.prefix(8))", from: from, to: to, kind: kind, label: label))
    if kind == .watch { shieldOpen = true }
    reproject()
  }

  func removeWatch(to episodeId: String) {
    overlay.watchLinks.removeAll { $0.to == episodeId }
    reproject()
  }

  func confirmCandidateEdge(_ edgeId: String) {
    overlay.confirmedEdges[edgeId] = "已确认 · 同属发布窗"
    reproject()
  }

  func dismissEdge(_ edgeId: String) {
    overlay.dismissedEdges.insert(edgeId)
    reproject()
  }

  func merge(srcId: String, into dstId: String) {
    guard srcId != dstId else { return }
    overlay.merges.append((srcId, dstId))
    if selectedId == srcId { selectedId = dstId }
    reproject()
  }

  func unmerge(_ dstId: String) {
    overlay.merges.removeAll { $0.dstId == dstId }
    reproject()
  }

  func simulateIncomingChange() {
    guard let target = episodes.first(where: { $0.systemOfRecord == "chat" && $0.status == .pending })
            ?? episodes.first(where: { $0.status == .pending })
            ?? episodes.first else { return }
    let nextRev = (overlay.contextRevs[target.id] ?? 1) + 1
    overlay.contextRevs[target.id] = nextRev
    let text = "等等，我刚换了新版数据表链接 v\(nextRev)，指标请按这版核对！"
    overlay.simulatedMessages.append(DeskSimulatedMessage(id: "sim_\(UUID().uuidString.prefix(8))", episodeId: target.id, author: target.person, text: text, at: Date()))
    overlay.staleReasons[target.id] = "感知层捕获 \(target.person) 新消息（rev.\(nextRev)）。为避免基于过期前提外发，旧草稿与备料已自动暂停。"
    if overlay.jobs[target.id] != nil { overlay.jobs[target.id]!.status = .stale }
    overlay.chiefMessages.append(DeskChiefMessage(id: "cr_\(UUID().uuidString.prefix(8))", own: false, at: Date(), text: "感知保护已触发：\(target.person) 发来新版链接 v\(nextRev)，已暂停「\(target.title)」旧草稿外发，请先重跑核对。", ref: "change/simulated/rev.\(nextRev)"))
    chiefUnread = true
    selectedId = target.id
    subView = .queue
    reproject()
  }

  func sendChiefMessage(_ raw: String) async {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let historyPayload = overlay.chiefMessages.suffix(8).map {
      ["role": $0.own ? "user" : "assistant", "content": String($0.text.prefix(1500))]
    }
    overlay.chiefMessages.append(DeskChiefMessage(id: "cu_\(UUID().uuidString.prefix(8))", own: true, at: Date(), text: text, ref: nil))
    chiefOfflineError = nil
    objectWillChange.send()

    guard await ensureCoreApiReady(),
          let reqBody = try? JSONSerialization.data(withJSONObject: [
            "question": text,
            "sensitivity": resolvedChiefSensitivity,
            "requestId": UUID().uuidString.lowercased(),
            "sessionId": chiefSessionId,
            "history": historyPayload,
            "maxTurns": 8,
            "timeoutMs": 45_000,
          ] as [String: Any]) else {
      let offlineMsg = "Core API 离线，无法执行幕僚对话。请检查本机 Core 服务连接后重试。"
      chiefOfflineError = offlineMsg
      overlay.chiefMessages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
      objectWillChange.send()
      return
    }

    chiefThinking = true
    defer { chiefThinking = false }

    do {
      let ask = CoreRequest<JSONValue>(
        method: .post, path: ["api", "chief", "ask"], query: [URLQueryItem(name: "stream", value: "1")], json: reqBody
      )
      let resp = try await api.eventsOrJSON(ask, timeout: 60)
      switch resp {
      case .json(let data):
        let res = try JSONDecoder().decode(SuperAgentChiefAnswer.self, from: data)
        var footers: [String] = []
        if let tools = res.toolCalls, !tools.isEmpty {
          footers.append("工具：" + tools.map(\.name).joined(separator: " → "))
        }
        if let m = res.meter {
          let sec = String(format: "%.1fs", Double(m.elapsedMs) / 1000.0)
          footers.append("缓存 \(m.cachedInputTokens)/\(m.inputTokens) · \(m.turns) 轮 · \(sec)")
        }
        if let drafts = res.draftKeys, !drafts.isEmpty {
          footers.append("已生成 \(drafts.count) 份待审批草稿（未外发）")
        }
        let body = footers.isEmpty ? res.answer : "\(res.answer)\n\n[\(footers.joined(separator: " · "))]"
        let ref = res.citations?.first ?? res.model ?? "api/chief/ask"
        overlay.chiefMessages.append(DeskChiefMessage(
          id: "ca_\(UUID().uuidString.prefix(8))",
          own: false,
          at: Date(),
          text: body,
          ref: ref,
          verificationBadge: res.verificationBadge,
          slowSourceLabel: res.slowSourceLabel
        ))
        await refreshSuperAgent()
        objectWillChange.send()

      case .events(let stream):
        let msgId = "ca_\(UUID().uuidString.prefix(8))"
        overlay.chiefMessages.append(DeskChiefMessage(id: msgId, own: false, at: Date(), text: "", ref: "api/chief/ask"))
        var accumulated = ""
        var toolNames: [String] = []
        var finalRef: String? = "api/chief/ask"
        var finalBadge: String?
        var finalSlowLabel: String?
        for try await ev in stream {
          guard let rawData = ev.data.data(using: .utf8),
                let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            continue
          }
          let chunkType = (obj["type"] as? String) ?? ev.name ?? ""
          switch chunkType {
          case "text_delta":
            let delta = (obj["text"] as? String) ?? (obj["delta"] as? String) ?? ""
            accumulated += delta
            if let idx = overlay.chiefMessages.firstIndex(where: { $0.id == msgId }) {
              overlay.chiefMessages[idx].text = accumulated
              objectWillChange.send()
            }
          case "tool_call":
            if let name = obj["name"] as? String, !name.isEmpty {
              toolNames.append(name)
            }
          case "done":
            let resultObj = obj["result"] as? [String: Any]
            if let answer = resultObj?["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            } else if let answer = obj["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            }
            if let model = (resultObj?["model"] as? String) ?? (obj["model"] as? String), !model.isEmpty {
              finalRef = model
            }
            finalBadge = (obj["verificationBadge"] as? String)
              ?? (resultObj?["verificationBadge"] as? String)
              ?? (obj["verification_badge"] as? String)
            finalSlowLabel = (obj["slowSourceLabel"] as? String)
              ?? (resultObj?["slowSourceLabel"] as? String)
              ?? (obj["slow_source_label"] as? String)
          case "error":
            let errText = (obj["message"] as? String) ?? (obj["error"] as? String) ?? "Chief SSE 流出错"
            throw NSError(domain: "ChiefSSE", code: 1, userInfo: [NSLocalizedDescriptionKey: errText])
          case "chief.proactive_turn":
            handleChiefSSEEvent(eventName: chunkType, dataString: ev.data)
          default:
            break
          }
        }
        if let idx = overlay.chiefMessages.firstIndex(where: { $0.id == msgId }) {
          let footer = toolNames.isEmpty ? "" : "\n\n[工具：\(toolNames.joined(separator: " → "))]"
          overlay.chiefMessages[idx].text = (accumulated.isEmpty ? "（幕僚未返回文本）" : accumulated) + footer
          overlay.chiefMessages[idx].ref = finalRef
          overlay.chiefMessages[idx].verificationBadge = finalBadge
          overlay.chiefMessages[idx].slowSourceLabel = finalSlowLabel
        }
        await refreshSuperAgent()
        objectWillChange.send()
      }
    } catch {
      let offlineMsg = "Core API 请求失败，幕僚当前离线：\(error.localizedDescription)"
      chiefOfflineError = offlineMsg
      overlay.chiefMessages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
      objectWillChange.send()
    }
  }

}
