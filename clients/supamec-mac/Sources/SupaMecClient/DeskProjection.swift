import AppKit
import Combine
import CryptoKit
import Foundation
import SwiftUI

enum DeskProjection {
  static func sha256Prefix(_ value: String, length: Int = 12) -> String {
    let digest = SHA256.hash(data: Data(value.utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(length))
  }

  static func parseISO(_ raw: String?) -> Date? {
    guard let raw else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: raw) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: raw)
  }

  static func shortTime(_ date: Date) -> String {
    date.formatted(.dateTime.month(.defaultDigits).day(.defaultDigits).hour().minute().locale(Locale(identifier: "zh_CN")))
  }

  static func extractQuotedName(_ label: String) -> String? {
    guard let open = label.firstIndex(of: "「"),
          let close = label[label.index(after: open)...].firstIndex(of: "」") else { return nil }
    let sub = String(label[label.index(after: open)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
    return sub.isEmpty ? nil : sub
  }

  static func inferredPerson(item: LedgerItem, bucket: DeskCoreBucket, proposal: RuleProposal?) -> String {
    if let proposal {
      if let cp = proposal.conditions.first(where: { $0.leaf.field == "counterparty" }), let name = extractQuotedName(cp.label) {
        return name
      }
      if let conv = proposal.conditions.first(where: { $0.leaf.field == "conversation" }), let name = extractQuotedName(conv.label) {
        return name
      }
    }
    if item.systemOfRecord == "codebase-mr" { return bucket == .waitingOther ? "评审同事" : "研发协作" }
    if item.systemOfRecord == "lark-approval" || item.systemOfRecord.hasSuffix("-approval") { return "外部审批" }
    return "协作对象"
  }

  static func stripTrailingPeriod(_ text: String) -> String {
    var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    while let last = s.last, last == "。" || last == "." { s.removeLast() }
    return s
  }

  static func latestEvidence(in history: [LedgerItem.Entry]) -> (entry: LedgerItem.Entry, ev: LedgerItem.Evidence)? {
    for entry in history.reversed() {
      if let ev = entry.evidence?.first(where: { $0.kind == "observation" || $0.kind == "event" || $0.kind == "reply" }) {
        return (entry, ev)
      }
    }
    if let last = history.last, let ev = last.evidence?.first { return (last, ev) }
    return nil
  }

  static func obsDisplayNumber(_ ref: String?) -> String? {
    guard let ref, ref.hasPrefix("observation/private/") else { return nil }
    let num = String(ref.dropFirst("observation/private/".count))
    return num.isEmpty ? nil : num
  }

  static func avatar(for sor: String, person: String, status: DeskEpisodeStatus) -> (asset: String?, mono: String, color: Color) {
    if sor == "codebase-mr" { return ("group-q4", "M", Theme.agent) }
    if sor == "lark-approval" {
      return status == .done ? (nil, "审", Theme.green) : ("group-launch", "审", Theme.agent)
    }
    if person == "小林" { return (nil, "林", Color(rgb: 0x8f4736)) }
    if person == "小周" { return (nil, "周", Color(rgb: 0x3b5f8a)) }
    return (nil, String(person.prefix(1)), Avatar.initialColor(person))
  }

  static func rankPending(_ list: [DeskEpisode], mode: DeskSortMode) -> [DeskEpisode] {
    func lev(_ e: DeskEpisode) -> Int {
      if e.systemOfRecord == "codebase-mr" { return 1 }
      if e.mergedCount > 1 { return 2 }
      if e.systemOfRecord == "chat" { return 3 }
      return 4
    }
    func quick(_ e: DeskEpisode) -> Int {
      if e.systemOfRecord == "chat" && e.mergedCount > 1 { return 1 }
      if e.systemOfRecord == "chat" { return 2 }
      if e.systemOfRecord == "codebase-mr" { return 3 }
      return 4
    }
    return list.sorted { a, b in
      if (a.staleReason != nil) != (b.staleReason != nil) { return a.staleReason != nil }
      if mode == .deadline {
        if a.ageHours != b.ageHours { return a.ageHours > b.ageHours }
        return a.id < b.id
      }
      let aReady = a.job?.status == .done ? 0 : 1
      let bReady = b.job?.status == .done ? 0 : 1
      if aReady != bReady { return aReady < bReady }
      let sa = mode == .quick ? quick(a) : lev(a)
      let sb = mode == .quick ? quick(b) : lev(b)
      if sa != sb { return sa < sb }
      if a.ageHours != b.ageHours { return a.ageHours > b.ageHours }
      return a.id < b.id
    }
  }

  static func build(
    page: LedgerPage,
    details: [String: LedgerItem],
    proposals: [String: RuleProposal],
    knowledgeById: [String: DeskKnowledgeSummary],
    noticeKnowledgeByObligation: [String: String],
    noticeKnowledgeByPrefix: [(prefix: String, project: String, id: String)],
    overlay: DeskOverlay,
    now: Date = Date()
  ) -> (episodes: [DeskEpisode], edges: [DeskEdge], mergedSaved: Int) {
    let rows: [(bucket: DeskCoreBucket, item: LedgerItem)] =
      page.pending_me.map { (.pendingMe, $0) }
      + page.waiting_other.map { (.waitingOther, $0) }
      + (page.snoozed ?? []).map { (.snoozed, $0) }
      + page.done_today.map { (.doneToday, $0) }
      + page.life.map { (.life, $0) }

    var order: [String] = []
    var groups: [String: (bucket: DeskCoreBucket, person: String, items: [LedgerItem])] = [:]

    for (bucket, item) in rows {
      let full = details[item.id] ?? item
      let person = inferredPerson(item: full, bucket: bucket, proposal: proposals[item.id])
      let key: String
      if bucket == .pendingMe && full.systemOfRecord == "chat" && person != "协作对象" {
        key = "chat:\(full.project ?? "默认"):\(person)"
      } else {
        key = "single:\(full.id)"
      }
      if groups[key] != nil {
        groups[key]!.items.append(full)
      } else {
        order.append(key)
        groups[key] = (bucket, person, [full])
      }
    }

    func resolveKnowledge(for item: LedgerItem) -> DeskKnowledgeSummary? {
      if let kid = noticeKnowledgeByObligation[item.id], let k = knowledgeById[kid] { return k }
      let head = item.conclusion.components(separatedBy: "·").first?.trimmingCharacters(in: .whitespaces) ?? ""
      if item.systemOfRecord == "lark-approval",
         let hit = noticeKnowledgeByPrefix.first(where: { $0.project == (item.project ?? "") && !head.isEmpty && $0.prefix.contains(head) }),
         let k = knowledgeById[hit.id] {
        return k
      }
      if item.systemOfRecord == "chat", let hit = knowledgeById.values.first(where: { $0.id.contains("聊天") }) {
        return hit
      }
      return nil
    }

    var episodes: [DeskEpisode] = []
    for key in order {
      guard var grp = groups[key] else { continue }
      grp.items.sort {
        (parseISO($0.history.first?.occurredAt) ?? now) < (parseISO($1.history.first?.occurredAt) ?? now)
      }
      let primary = grp.items[0]
      let project = primary.project ?? "默认项目"
      let sor = primary.systemOfRecord
      let id = key.hasPrefix("single:") ? "ep_\(primary.id.prefix(12))" : "ep_grp_\(sha256Prefix(key))"
      let earliest = parseISO(primary.history.first?.occurredAt) ?? now
      let ageHours = max(1, Int((now.timeIntervalSince(earliest) / 3600).rounded()))
      let mergedCount = grp.items.count
      let wal = overlay.walReceipts.first(where: { $0.episodeId == id })
      var status: DeskEpisodeStatus = grp.bucket == .pendingMe ? .pending : grp.bucket == .doneToday ? .done : .watching
      if wal != nil && status == .pending { status = .done }

      let job = overlay.jobs[id]
      let stale = overlay.staleReasons[id]
      let rev = overlay.contextRevs[id] ?? 1
      let kw = resolveKnowledge(for: primary)

      let cleanPrimary = primary.conclusion
        .replacingOccurrences(of: " · 待我评审", with: "")
        .replacingOccurrences(of: " · 待我审批", with: "")
        .replacingOccurrences(of: " · 我在等评审", with: "")
      let title = mergedCount > 1 ? "\(project) · \(grp.person)（\(mergedCount) 项合并）" : "\(project) · \(cleanPrimary)"

      let stageLabel: String
      if wal != nil { stageLabel = "已登记 WAL" }
      else if stale != nil { stageLabel = "上下文变更" }
      else if grp.bucket == .snoozed { stageLabel = "已推迟" }
      else if let job, job.status == .running { stageLabel = "\(job.worker.name) 推进中" }
      else if let job, job.status == .done { stageLabel = "产出待审" }
      else if status == .pending { stageLabel = L10n.text("待处理", "To Do") }
      else if status == .done { stageLabel = L10n.text("已完成", "Completed") }
      else { stageLabel = L10n.text("等待对方", "Waiting") }

      let ownerLabel: String
      if status == .done { ownerLabel = "当前状态：已完结" }
      else if status == .watching {
        if grp.bucket == .snoozed { ownerLabel = "当前状态：本人已推迟" }
        else { ownerLabel = "当前责任人：\(grp.person)" }
      } else if sor == "lark-approval" { ownerLabel = "当前责任人：我（需亲办审批）" }
      else { ownerLabel = "当前责任人：我" }

      let tag: String
      if wal != nil { tag = wal?.provenanceBadge ?? "已登记 WAL" }
      else if stale != nil { tag = "收到新消息 · 待重跑" }
      else if grp.bucket == .snoozed {
        if primary.until?.condition == "system_complete" { tag = "推迟至办结" }
        else if primary.until?.condition == "reply" { tag = "等对方回复" }
        else if let d = parseISO(primary.until?.time) { tag = "推迟至 \(shortTime(d))" }
        else { tag = "已推迟" }
      } else if mergedCount > 1 { tag = "已合并 \(mergedCount) 条 · \(ageHours)h" }
      else { tag = "\(primary.sourceTitle?.zh ?? sor) · \(ageHours)h" }

      var badges: [String] = []
      if sor == "codebase-mr" { badges.append("合并请求") }
      else if sor == "lark-approval" || sor.hasSuffix("-approval") { badges.append(status == .done ? "审批已转交" : "外部审批 · 不代点") }
      else { badges.append("会话请求 \(mergedCount)") }
      if let kw { badges.append("约定 \(kw.hoursLabel)h (v\(kw.revision))") }
      if !primary.offeredReplies.isEmpty { badges.append("含本人追问") }

      let suggested: DeskWorker? = status != .pending ? nil : sor == "codebase-mr" ? .codex : (sor == "lark-approval" || sor.hasSuffix("-approval")) ? .manus : .claude
      let codeHead = primary.conclusion.components(separatedBy: "·").first?.trimmingCharacters(in: .whitespaces) ?? primary.conclusion
      let extLink: (String, String)? = status != .pending ? nil : (sor == "lark-approval" || sor.hasSuffix("-approval"))
        ? ("前往审批系统亲办 \(codeHead) ↗", "遵守 P1 红线：应用内不代点审批。你在审批系统处理完后，Core 将通过 SoR 实查自动完结。")
        : sor == "codebase-mr"
          ? ("前往 Codebase 查看 \(codeHead) ↗", "目标实体：\(primary.entityKey ?? primary.conclusion)")
          : nil

      var wiki: [DeskWikiLine] = grp.items.map { it in
        let latest = it.history.last
        let found = latestEvidence(in: it.history)
        let obsRef = found?.ev.kind == "observation" ? found?.ev.ref : nil
        let msgRef = (found?.ev.kind == "event" || found?.ev.kind == "reply") ? found?.ev.ref : nil
        let cleanReason = stripTrailingPeriod(latest?.reason ?? it.conclusion)
        let itStart = parseISO(it.history.first?.occurredAt) ?? now
        let itAge = max(1, Int((now.timeIntervalSince(itStart) / 3600).rounded()))
        let checked = shortTime(parseISO(latest?.occurredAt) ?? now)
        let text = it.systemOfRecord == "chat"
          ? "\(grp.person) \(itAge) 小时前提出「\(it.conclusion)」，最新记录：\(cleanReason)。"
          : "\(it.conclusion)（\(it.sourceTitle?.zh ?? it.systemOfRecord)），最新状态于 \(checked) 核验：\(cleanReason)。"
        let label = obsDisplayNumber(obsRef).map { "observation #\($0)" }
          ?? (msgRef?.components(separatedBy: "/").last.map { "消息 #\($0)" })
          ?? it.systemOfRecord
        return DeskWikiLine(id: it.id, text: text, refLabel: label, item: it, entry: found?.entry, observationRef: obsRef, messageRef: msgRef)
      }
      if let kw, status == .pending {
        wiki.append(DeskWikiLine(
          id: "kw-\(kw.id)-\(kw.revision)",
          text: "适用项目约定「\(kw.id)」当前为 \(kw.hoursLabel) 小时（第 \(kw.revision) 版，来源 \(kw.version.source.anchor)）。",
          refLabel: "知识 @v\(kw.revision)",
          item: nil, entry: nil, observationRef: nil, messageRef: nil
        ))
      }

      var timeline: [DeskTimelineRow] = []
      for it in grp.items {
        for (idx, h) in it.history.enumerated() {
          let ev = h.evidence?.first
          let obsRef = ev?.kind == "observation" ? ev?.ref : nil
          let msgRef = (ev?.kind == "event" || ev?.kind == "reply") ? ev?.ref : nil
          let dt = parseISO(h.occurredAt) ?? now
          timeline.append(DeskTimelineRow(
            id: "\(it.id)-\(idx)-\(h.occurredAt)",
            at: dt,
            actor: it.systemOfRecord == "chat" ? grp.person : (it.sourceTitle?.zh ?? it.systemOfRecord),
            kind: h.state == "done" ? "完结" : obsRef != nil ? "实查" : "消息",
            text: mergedCount > 1 ? "\(it.conclusion)：\(stripTrailingPeriod(h.reason))" : stripTrailingPeriod(h.reason),
            item: it, entry: h, observationRef: obsRef, messageRef: msgRef
          ))
        }
      }
      for sm in overlay.simulatedMessages where sm.episodeId == id {
        timeline.append(DeskTimelineRow(id: sm.id, at: sm.at, actor: sm.author, kind: "新消息", text: sm.text, item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      if let job, job.status == .done || job.status == .stale {
        timeline.append(DeskTimelineRow(id: job.id, at: job.finishedAt ?? job.startedAt, actor: job.worker.name, kind: job.status == .stale ? "已过期" : "备料", text: job.summary, item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      if let wal {
        timeline.append(DeskTimelineRow(id: wal.id, at: wal.recordedAt, actor: "我", kind: "WAL", text: "\(wal.provenanceBadge ?? "〔manual〕") 批准外发草稿（幂等键 \(wal.idempotencyKey.prefix(8))）", item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      timeline.sort { $0.at < $1.at }

      let firstFound = latestEvidence(in: primary.history)
      let firstObs = firstFound?.ev.kind == "observation" ? firstFound?.ev.ref : nil
      let firstMsg = (firstFound?.ev.kind == "event" || firstFound?.ev.kind == "reply") ? firstFound?.ev.ref : nil

      var draft: [DeskDraftSegment]? = nil
      if status == .pending {
        if sor == "codebase-mr" {
          let obsCite = DeskCitation(id: "obs-mr", kind: "业务查证", label: "Codebase · #\(obsDisplayNumber(firstObs) ?? "live")", detail: "\(primary.conclusion)（来自本机 Core 实查）", knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: firstObs, messageRef: nil)
          if let job, job.status == .done {
            let jobCite = DeskCitation(id: "job-mr", kind: "Codex 备料", label: "\(job.id.prefix(10)) · rev.\(job.boundRev)", detail: job.summary, knowledge: nil, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            draft = [
              .init(id: "s1", text: "我已完成 ", citation: nil),
              .init(id: "s2", text: codeHead, citation: obsCite),
              .init(id: "s3", text: " 预审，", citation: nil),
              .init(id: "s4", text: "核心改动与边界检查已整理完毕", citation: jobCite),
              .init(id: "s5", text: "；建议补一条超时重试上限断言，确认后我直接 Approve。", citation: nil),
            ]
          } else {
            draft = [
              .init(id: "s1", text: "收到，", citation: nil),
              .init(id: "s2", text: codeHead, citation: obsCite),
              .init(id: "s3", text: " 我先安排 Codex 只读预审 diff 与边界用例，稍后同步评审结论。", citation: nil),
            ]
          }
        } else if sor == "lark-approval" || sor.hasSuffix("-approval") {
          let aprCite = DeskCitation(id: "obs-apr", kind: "审批实查", label: "\(sor) · #\(obsDisplayNumber(firstObs) ?? "live")", detail: "\(primary.conclusion)（不代点审批，需本人亲办）", knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: firstObs, messageRef: nil)
          var segs: [DeskDraftSegment] = [
            .init(id: "a1", text: "单据 ", citation: nil),
            .init(id: "a2", text: codeHead, citation: aprCite),
            .init(id: "a3", text: job?.status == .done ? " 前置核对已完成，" : " 我已收到，", citation: nil),
          ]
          if let kw {
            let kwCite = DeskCitation(id: "kw-apr", kind: "签名知识", label: "\(kw.id)@v\(kw.revision)", detail: kw.excerpt?.text ?? "当前值 \(kw.hoursLabel) 小时", knowledge: kw, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            segs.append(.init(id: "a4", text: "按咱们 ", citation: nil))
            segs.append(.init(id: "a5", text: "\(kw.hoursLabel) 小时审批约定", citation: kwCite))
            segs.append(.init(id: "a6", text: "，", citation: nil))
          }
          segs.append(.init(id: "a7", text: "确认前置变更后我去审批系统里处理。", citation: nil))
          draft = segs
        } else {
          let topics = grp.items.map { "「\($0.conclusion)」" }.joined(separator: "与")
          let msgCite = DeskCitation(id: "msg-p", kind: "消息原文", label: "\(grp.person) · \(mergedCount) 条", detail: grp.items.map { stripTrailingPeriod($0.history.first?.reason ?? $0.conclusion) }.joined(separator: " / "), knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: nil, messageRef: firstMsg)
          let mid = job?.status == .done
            ? (rev > 1 ? " 已基于最新消息重新预核完成，口径一致，" : " 已先做只读预核，待补齐最新链接后")
            : " 我合并一起看。方便的话把最新材料链接发我一下，"
          var segs: [DeskDraftSegment] = [
            .init(id: "c1", text: "\(grp.person)，", citation: nil),
            .init(id: "c2", text: topics, citation: msgCite),
            .init(id: "c3", text: mid, citation: nil),
          ]
          if let kw {
            let kwCite = DeskCitation(id: "kw-chat", kind: "签名知识", label: "\(kw.id)@v\(kw.revision)", detail: kw.excerpt?.text ?? "当前值 \(kw.hoursLabel) 小时", knowledge: kw, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            segs.append(.init(id: "c4", text: "按咱们 ", citation: nil))
            segs.append(.init(id: "c5", text: "\(kw.hoursLabel) 小时约定", citation: kwCite))
            segs.append(.init(id: "c6", text: "，", citation: nil))
          }
          segs.append(.init(id: "c7", text: "今天下班前给你明确结论。", citation: nil))
          draft = segs
        }
      }

      let av = avatar(for: sor, person: grp.person, status: status)
      let slaHours = max(1, kw?.hours ?? 48)
      let urgency = status == .done ? 0.08 : status == .watching ? 0.3 : min(0.98, max(0.35, Double(ageHours) / slaHours * 0.9))

      episodes.append(DeskEpisode(
        id: id, title: title, project: project, person: grp.person, ownerLabel: ownerLabel,
        status: status, coreBucket: grp.bucket, stageLabel: stageLabel, tag: tag,
        ageHours: ageHours, urgency: urgency, mergedCount: mergedCount,
        primary: primary, members: grp.items, systemOfRecord: sor,
        assetIcon: av.asset, monogram: av.mono, monogramColor: av.color,
        subBadges: badges, suggestedWorker: suggested, externalLink: extLink,
        knowledge: kw, wiki: wiki, draftSegments: draft, customDraft: overlay.customDrafts[id],
        targetLabel: L10n.text("发送至 · \(sor == "chat" ? grp.person : project)", "To · \(sor == "chat" ? grp.person : project)"),
        job: job, staleReason: stale, blockedBy: nil, contextRev: rev,
        walReceipt: wal, feedback: overlay.feedback[id], timeline: timeline, isManualMerge: false
      ))
    }

    // Apply user manual canvas merges
    for m in overlay.merges {
      guard m.srcId != m.dstId,
            let sIdx = episodes.firstIndex(where: { $0.id == m.srcId }),
            let dIdx = episodes.firstIndex(where: { $0.id == m.dstId }) else { continue }
      let src = episodes[sIdx]
      let tail = src.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? src.title
      episodes[dIdx].title += " + \(tail)"
      episodes[dIdx].mergedCount += src.mergedCount
      episodes[dIdx].members.append(contentsOf: src.members)
      for b in src.subBadges where !episodes[dIdx].subBadges.contains(b) { episodes[dIdx].subBadges.append(b) }
      episodes[dIdx].wiki.append(contentsOf: src.wiki)
      episodes[dIdx].timeline.append(contentsOf: src.timeline)
      episodes[dIdx].timeline.sort { $0.at < $1.at }
      episodes[dIdx].isManualMerge = true
      episodes.remove(at: sIdx)
    }

    // Resolve conditional Watch prerequisites (auto-wake if prerequisite closed!)
    for wl in overlay.watchLinks where wl.kind == .watch {
      guard let from = episodes.first(where: { $0.id == wl.from }),
            let toIdx = episodes.firstIndex(where: { $0.id == wl.to }) else { continue }
      if from.status == .done {
        episodes[toIdx].blockedBy = nil
        if episodes[toIdx].coreBucket == .pendingMe && episodes[toIdx].walReceipt == nil {
          episodes[toIdx].status = .pending
          episodes[toIdx].stageLabel = "前置已完结"
        }
      } else {
        episodes[toIdx].blockedBy = (from.id, from.title)
        if episodes[toIdx].status == .pending {
          episodes[toIdx].status = .watching
          episodes[toIdx].stageLabel = "待前置完成"
          episodes[toIdx].ownerLabel = L10n.text("当前状态：等待前置事项完成", "Status: Waiting on prerequisite")
        }
      }
    }

    // Edges: watch -> deterministic solid (symmetric!) -> AI candidate dashed
    var edges: [DeskEdge] = []
    var seen: Set<String> = []
    let liveIds = Set(episodes.map(\.id))
    func addEdge(_ e: DeskEdge) {
      guard e.from != e.to, liveIds.contains(e.from), liveIds.contains(e.to),
            !overlay.dismissedEdges.contains(e.id) else { return }
      let pair = "\(e.from)->\(e.to)"
      guard seen.insert(pair).inserted else { return }
      edges.append(e)
    }
    for wl in overlay.watchLinks { addEdge(wl) }
    for i in 0..<episodes.count {
      for j in (i + 1)..<episodes.count {
        let a = episodes[i], b = episodes[j]
        if a.systemOfRecord == "codebase-mr" && b.systemOfRecord == "codebase-mr" && a.project == b.project {
          addEdge(.init(id: "solid-mr-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同仓库 MR"))
        } else if a.systemOfRecord == "lark-approval" && b.systemOfRecord == "lark-approval" && a.project == b.project {
          addEdge(.init(id: "solid-apr-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同审批定义"))
        } else if a.project == b.project &&
          ((a.systemOfRecord == "chat" && b.systemOfRecord == "lark-approval" && (b.status == .pending || b.blockedBy != nil))
            || (b.systemOfRecord == "chat" && a.systemOfRecord == "lark-approval" && (a.status == .pending || a.blockedBy != nil))) {
          addEdge(.init(id: "solid-proj-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同项目 · \(a.project)"))
        }
      }
    }
    if let pendingMr = episodes.first(where: { $0.systemOfRecord == "codebase-mr" && $0.status == .pending }),
       let pendingApr = episodes.first(where: { $0.systemOfRecord == "lark-approval" && ($0.status == .pending || $0.blockedBy?.id == pendingMr.id) }),
       !overlay.watchLinks.contains(where: { $0.from == pendingMr.id && $0.to == pendingApr.id }) {
      let cid = "cand-\(pendingMr.id)-\(pendingApr.id)"
      if let confirmed = overlay.confirmedEdges[cid] {
        addEdge(.init(id: cid, from: pendingMr.id, to: pendingApr.id, kind: .solid, label: confirmed))
      } else {
        addEdge(.init(id: cid, from: pendingMr.id, to: pendingApr.id, kind: .dashed, label: "AI 候选 · 可设为阻塞触发"))
      }
    }

    let rawPendingCount = page.pending_me.count
    let clusteredPending = episodes.filter { $0.coreBucket == .pendingMe }.count
    return (episodes, edges, max(0, rawPendingCount - clusteredPending))
  }

  static func intel(for ep: DeskEpisode, allPending: [DeskEpisode], mode: DeskSortMode, frozen: Bool) -> DeskCardIntel {
    let mrPending = allPending.first(where: { $0.systemOfRecord == "codebase-mr" })
    let aprPending = allPending.first(where: { $0.systemOfRecord == "lark-approval" })
    if ep.staleReason != nil {
      return .init(signal: "新消息已暂停", tone: .warn, why: "\(ep.person)发来新变更，旧草稿已拦截", quickLabel: "重跑 \((ep.suggestedWorker ?? .claude).name)", quickAction: .dispatch(ep.suggestedWorker ?? .claude))
    }
    if let job = ep.job, job.status == .running {
      return .init(signal: "\(job.worker.name) 备料中…", tone: .purple, why: "后台只读运行，不阻塞处理其他项", quickLabel: "看执行日志", quickAction: .openWorker(job.worker))
    }
    if let job = ep.job, job.status == .done {
      return .init(signal: L10n.text("草稿已更新", "Draft updated"), tone: .green, why: L10n.text("已填入最新核对结果，确认后即可发送", "Updated with latest findings; ready to send"), quickLabel: frozen ? L10n.text("已暂停", "Paused") : L10n.text("确认发送", "Confirm & Send"), quickAction: .approve)
    }
    if ep.systemOfRecord == "codebase-mr" {
      return .init(
        signal: aprPending != nil ? "关键前置 · 解锁审批" : "仅差本人评审",
        tone: .purple,
        why: mode == .quick ? "需代码预审 · 建议先派 Codex" : (aprPending != nil ? "审完可顺带解锁同窗口前置审批" : "等待本人有效审批结论"),
        quickLabel: "派 Codex 预审",
        quickAction: .dispatch(.codex)
      )
    }
    if ep.mergedCount > 1 {
      return .init(
        signal: "已合并 \(ep.mergedCount) → 1 条",
        tone: .green,
        why: mode == .quick ? "快速回复 · 1 次收口 \(ep.mergedCount) 项" : "已把 \(ep.person) 的 \(ep.mergedCount) 条请求合写 1 份草稿",
        quickLabel: "派 Claude 预核",
        quickAction: .dispatch(.claude)
      )
    }
    if ep.systemOfRecord == "lark-approval" {
      if let mrPending {
        return .init(signal: "受 MR 牵制", tone: .neutral, why: "可先挂条件 Watch，等 MR 完结再唤醒", quickLabel: "等 MR 完结后提醒", quickAction: .watchPrerequisite(mrPending.id))
      }
      return .init(signal: "需亲办审批", tone: .neutral, why: "不代点审批，需前往审批系统亲办", quickLabel: "派 Manus 预检", quickAction: .dispatch(.manus))
    }
    return .init(signal: "已逾 \(ep.ageHours)h", tone: .neutral, why: mode == .quick ? "单条会话请求 · 可直接预核回复" : "来自 \(ep.person) 的未结请求", quickLabel: "派 Claude 预核", quickAction: .dispatch(.claude))
  }

  static func strategy(pending: [DeskEpisode], mode: DeskSortMode, mergedSaved: Int) -> DeskStrategy {
    guard !pending.isEmpty else {
      return .init(headline: L10n.text("当前待处理事项已全部清空", "All caught up — 0 open tasks"), body: L10n.text("后台正按约定安静跟进，有新进展或到期前不会打扰你。", "Monitoring updates quietly; we will only notify you when needed."), batchIds: [])
    }
    let batch = pending.compactMap { ep -> (String, String, DeskWorker)? in
      guard ep.job == nil, let w = ep.suggestedWorker, w == .codex || w == .claude else { return nil }
      return (ep.id, ep.title, w)
    }.prefix(3)
    if let stale = pending.first(where: { $0.staleReason != nil }) {
      let short = stale.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? stale.title
      return .init(headline: "先重跑：\(short)", body: "感知层刚收到新变更，已暂停旧草稿并将其提到首位。", batchIds: [])
    }
    let running = pending.filter { $0.job?.status == .running }
    if !running.isEmpty {
      var names: [String] = []
      for e in running {
        if let n = e.job?.worker.name, !names.contains(n) { names.append(n) }
      }
      let other = pending.first(where: { $0.job?.status != .running })
      let body = other.map { "趁执行间隙，可以先看「\($0.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? $0.title)」。" }
        ?? "备料完成后会自动回填进草稿。"
      return .init(headline: "\(names.joined(separator: "、")) 正在后台备料", body: body, batchIds: [])
    }
    let ready = pending.filter { $0.job?.status == .done }
    if ready.count == pending.count {
      return .init(headline: L10n.text("\(ready.count) 项草稿已准备就绪", "\(ready.count) drafts ready to send"), body: L10n.text("依次核对原文来源即可确认发送（演示环境不实际外发）。", "Review sources and confirm sending."), batchIds: [])
    }
    if let first = ready.first {
      let short = first.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? first.title
      return .init(headline: L10n.text("\(ready.count) 项已就绪，可优先发送", "\(ready.count) ready — review & send"), body: L10n.text("「\(short)」已完成核对，可直接确认发送。", "\"\(short)\" has been verified and is ready to send."), batchIds: Array(batch))
    }
    let top = pending[0]
    let short = top.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? top.title
    switch mode {
    case .quick:
      return .init(headline: "先清最快的一项：\(short)", body: "已按处理轻重重排，合并后的请求一次回复即可收口。", batchIds: Array(batch))
    case .deadline:
      return .init(headline: "最长已等待 \(top.ageHours) 小时", body: "已按最早发起时间排序；也可切「解阻塞」优先打通前置。", batchIds: Array(batch))
    case .leverage:
      let body = mergedSaved > 0
        ? "已将同人重复请求自动合并（省 \(mergedSaved) 条）；可一键并行预跑只读备料。"
        : "已按前置依赖与就绪度排序。"
      return .init(headline: "建议先办 \(short)", body: body, batchIds: Array(batch))
    }
  }

  static func isValidRef(_ raw: String, kind: String? = nil) -> Bool {
    let parts = raw.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 4, parts[0].hasPrefix("ref:"), parts[0].count > 4, !parts[1].isEmpty, !parts[3].isEmpty else {
      return false
    }
    if parts.contains(where: { $0.contains(where: { $0.isWhitespace }) }) { return false }
    let refKind = String(parts[2])
    if let kind { return refKind == kind }
    return ["conversation", "message", "participant", "entity"].contains(refKind)
  }

  static func refComponents(_ raw: String) -> (platform: String, tenant: String, kind: String, nativeId: String)? {
    guard isValidRef(raw) else { return nil }
    let parts = raw.split(separator: "/", omittingEmptySubsequences: false)
    let platform = String(parts[0].dropFirst(4))
    return (platform, String(parts[1]), String(parts[2]), String(parts[3]))
  }

  static func toParticipantRef(_ raw: String, platform: String = "channel", tenant: String = "local") -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if isValidRef(trimmed, kind: "participant") { return trimmed }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
    let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    guard !encoded.isEmpty else { return nil }
    return "ref:\(platform)/\(tenant)/participant/\(encoded)"
  }

  static func outboundMetadata(for ep: DeskEpisode, proposal: RuleProposal?) -> DeskOutboundMetadata {
    let sanitizedId = ep.primary.id.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
    let convLeaf = proposal?.conditions.first(where: { $0.leaf.field == "conversation" })
    let convLeafRef: String? = {
      guard let leaf = convLeaf, case .one(let value) = leaf.leaf.value, isValidRef(value, kind: "conversation") else { return nil }
      return value
    }()
    let sourceNameConvRef = ep.primary.sourceNames?.keys.sorted().first(where: { isValidRef($0, kind: "conversation") })
    let entityConvRef = ep.primary.entityKey.flatMap { isValidRef($0, kind: "conversation") ? $0 : nil }
    let targetRef = entityConvRef ?? convLeafRef ?? sourceNameConvRef ?? "ref:channel/local/conversation/\(sanitizedId.isEmpty ? "unknown" : sanitizedId)"
    let targetParts = refComponents(targetRef)
    let platform = targetParts?.platform ?? "channel"
    let tenant = targetParts?.tenant ?? "local"

    let participantKeysFromSourceNames = (ep.primary.sourceNames?.keys.sorted() ?? []).filter {
      isValidRef($0, kind: "participant") && $0 != ep.primary.owner
    }
    let convLabelLower = (convLeaf?.label ?? "").lowercased()
    let targetNativeLower = (targetParts?.nativeId ?? "").lowercased()
    let targetKind: String
    if convLabelLower.contains("topic") || convLabelLower.contains("thread") || convLabelLower.contains("话题")
      || targetNativeLower.contains("topic") || targetNativeLower.contains("thread") {
      targetKind = "topic"
    } else if (convLabelLower.contains("group") || convLabelLower.contains("群"))
      && !convLabelLower.contains("单聊") && !convLabelLower.contains("私聊") {
      targetKind = "group"
    } else if targetNativeLower.contains("group") || targetNativeLower.hasPrefix("oc_grp") {
      targetKind = "group"
    } else if participantKeysFromSourceNames.count > 1 {
      targetKind = "group"
    } else if ep.systemOfRecord == "codebase-mr" || ep.systemOfRecord == "lark-approval"
      || ep.title.contains("群") || ep.person.contains("群") || ep.person == "评审同事" || ep.person == "研发协作" {
      targetKind = "group"
    } else {
      targetKind = "dm"
    }

    let text = ep.plainDraftText
    let wikiMsgRef = ep.wiki.compactMap(\.messageRef).first(where: { isValidRef($0, kind: "message") })
    let historyMsgRef = ep.primary.history.reversed()
      .flatMap { $0.evidence ?? [] }
      .map(\.ref)
      .first(where: { isValidRef($0, kind: "message") })
    let replyMessageRef = wikiMsgRef ?? historyMsgRef
    let op: [String: Any]
    if let replyMessageRef {
      op = ["kind": "reply", "text": text, "target": replyMessageRef]
    } else {
      op = ["kind": "send", "text": text]
    }

    var audienceSet = Set<String>()
    if let cpLeaf = proposal?.conditions.first(where: { $0.leaf.field == "counterparty" }) {
      switch cpLeaf.leaf.value {
      case .one(let v):
        if let ref = toParticipantRef(v, platform: platform, tenant: tenant) { audienceSet.insert(ref) }
      case .many(let arr):
        for v in arr {
          if let ref = toParticipantRef(v, platform: platform, tenant: tenant) { audienceSet.insert(ref) }
        }
      }
    }
    for key in participantKeysFromSourceNames {
      audienceSet.insert(key)
    }
    if let waitingFor = ep.primary.waitingFor,
       let ref = toParticipantRef(waitingFor, platform: platform, tenant: tenant) {
      audienceSet.insert(ref)
    }
    if audienceSet.isEmpty {
      let fallbackName = ep.person.trimmingCharacters(in: .whitespacesAndNewlines)
      let fallback = fallbackName.isEmpty ? ep.primary.id : fallbackName
      if let ref = toParticipantRef(fallback, platform: platform, tenant: tenant) {
        audienceSet.insert(ref)
      }
    }
    let audience = audienceSet.sorted()

    let knowledgeRevisions: [String] = ep.knowledge.map { ["\($0.id)@\($0.revision)"] } ?? []

    var provenance: [[String: String]] = []
    var seenProv = Set<String>()
    func appendProv(kind: String, ref: String, sensitivity: String) {
      let cleanRef = ref.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanRef.isEmpty else { return }
      let normKind = kind == "conversation" ? "conversation" : "entity"
      let normSens = ["normal", "l4", "unknown"].contains(sensitivity) ? sensitivity : "unknown"
      let key = "\(normKind)\0\(cleanRef)\0\(normSens)"
      if seenProv.insert(key).inserted {
        provenance.append([
          "kind": normKind,
          "ref": cleanRef,
          "sensitivity": normSens,
        ])
      }
    }

    for member in ep.members {
      if let ek = member.entityKey?.trimmingCharacters(in: .whitespacesAndNewlines), !ek.isEmpty {
        let k = isValidRef(ek, kind: "conversation") ? "conversation" : "entity"
        appendProv(kind: k, ref: ek, sensitivity: "unknown")
      } else {
        appendProv(kind: "entity", ref: member.id, sensitivity: "unknown")
      }
    }
    if let kw = ep.knowledge {
      appendProv(kind: "entity", ref: "knowledge/\(kw.id)@\(kw.revision)", sensitivity: "unknown")
    }
    if provenance.isEmpty {
      let k = isValidRef(targetRef, kind: "conversation") ? "conversation" : "entity"
      appendProv(kind: k, ref: targetRef, sensitivity: "unknown")
    }

    // Fail closed to false (triggers first_contact 2-tap red-line confirmation) when unknown.
    let ownerHasSentToTarget = ep.ownerHasSentToTarget ?? false
    let ownerHasPostedInTarget = ep.ownerHasPostedInTarget ?? false

    return DeskOutboundMetadata(
      targetRef: targetRef,
      targetKind: targetKind,
      op: op,
      audience: audience,
      knowledgeRevisions: knowledgeRevisions,
      provenance: provenance,
      ownerHasSentToTarget: ownerHasSentToTarget,
      ownerHasPostedInTarget: ownerHasPostedInTarget
    )
  }
}
