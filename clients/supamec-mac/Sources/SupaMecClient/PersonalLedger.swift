import SwiftUI
import AppKit
import SupaMecAPI

struct LedgerItem: Decodable, Identifiable, Equatable {
  struct Evidence: Decodable, Equatable { let kind, ref: String }
  struct Entry: Decodable, Equatable {
    let state, occurredAt, reason: String
    let evidence: [Evidence]?
  }
  let owner, project, entityKey, conclusionEn: String?
  struct ReplyTarget: Decodable, Equatable, Identifiable {
    let token, label, sentAt:String
    let excerpt, qualifier:String?
    var id:String { token }
  }
  let replyTargets:[ReplyTarget]?
  var offeredReplies:[ReplyTarget] {
    (replyTargets ?? []).filter { t in
      t.token.utf8.count==64 && t.token.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } &&
        !t.label.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
    }
  }
  struct Until: Decodable, Equatable { let time, condition: String? }
  let actionVersion: String?
  private(set) var actionAsOf: String?
  let undoUntil: String?
  let until: Until?
  struct Counterparty: Decodable, Equatable { let ref, name: String }
  var counterparty: Counterparty? = nil
  var pendingSince: String? = nil
  var freshness: String? = nil
  var streams: [String]? = nil
  var sourceNames: [String:String]? = nil
  var waitingFor: String? = nil
  var calendarReservationAccount: String? = nil
  var dueAt: String? = nil
  var direction: String? = nil
  struct Progress: Decodable, Equatable { let kind, event: String }
  /// What the agent last read about this item from a message.
  var progress: Progress? = nil
  struct Resolution: Decodable, Equatable { let kind: String }
  var resolution: Resolution? = nil
  var deadlineBasis: String? = nil
  let sourceTitle: EvidenceLabel?
  let id, state, conclusion, systemOfRecord: String
  let history: [Entry]

  /// How a wrong "done" is taken back. A close the source itself reports has no way back from here.
  enum Reopening: Equatable { case progress(String), owner }
  var reopening: Reopening? {
    guard state == "done" else { return nil }
    if let progress, progress.kind == "done" { return .progress(progress.event) }
    return resolution?.kind == "manual" ? .owner : nil
  }

  func sameTask(as other: LedgerItem) -> Bool {
    // Only the observation time changes on every read.
    var snapshot = self
    snapshot.actionAsOf = other.actionAsOf
    return snapshot == other
  }
}
struct LedgerPage: Decodable {
  let pending_me, waiting_other, done_today, life: [LedgerItem]
  let snoozed: [LedgerItem]?
  let verificationIncomplete: Bool?
  var items: [LedgerItem] { pending_me + waiting_other + done_today + life + (snoozed ?? []) }

  func sameTasks(as other: LedgerPage) -> Bool {
    verificationIncomplete == other.verificationIncomplete &&
      pending_me.elementsEqual(other.pending_me) { $0.sameTask(as: $1) } &&
      waiting_other.elementsEqual(other.waiting_other) { $0.sameTask(as: $1) } &&
      done_today.elementsEqual(other.done_today) { $0.sameTask(as: $1) } &&
      life.elementsEqual(other.life) { $0.sameTask(as: $1) } &&
      (snoozed ?? []).elementsEqual(other.snoozed ?? []) { $0.sameTask(as: $1) }
  }
}

@MainActor final class LedgerReader: ObservableObject {
  @Published private(set) var showingBriefings=false
  @Published private(set) var briefings:BriefingPage?
  @Published private(set) var focusDecision:CoreDecision?
  private var visibleItems:[LedgerItem] { showingBriefings ? briefings?.items ?? [] : page?.items ?? [] }
  @Published private(set) var page: LedgerPage?
  @Published private(set) var detail: LedgerItem?
  @Published private(set) var failed = false
  @Published private(set) var saving = false
  @Published private(set) var actionError: String?
  @Published private(set) var rules: [RuleSummary] = []
  @Published private(set) var ruleDetail: String?
  @Published var notice: String?
  private var pending: (id:String, version:String, choice:LedgerChoice, payload:Data)?
  private var listRequest = UUID()
  private var detailRequest = UUID()
  private var opening: String?
  var api: CoreClient
  init(_ api: CoreClient) { self.api = api }

  func close() { focusDecision=nil; ruleDetail=nil; notice=nil; detailRequest = UUID(); opening = nil; detail = nil; actionError = nil; pending = nil; saving = false }
  func hide() { listRequest = UUID(); close(); page = nil; briefings=nil; rules=[]; failed = false }
  func openRule(_ id:String) { close(); guard rules.contains(where:{$0.id==id}) else { return }; ruleDetail=id }
  func ruleEnabled(_ result:RuleActivation, english:Bool) async {
    close()
    notice=english ? "Rule enabled: \(result.rule.description). Ignored \(result.ignored.count) open items." :
      "已启用规则：\(result.rule.description)。一并忽略 \(result.ignored.count) 项待处理事项。"
    await refresh()
  }
  func toggleBriefings() {
    hide(); showingBriefings.toggle()
  }
  func openWatch(_ id:Int) async {
    close()
    let key=detailRequest
    guard let target=briefings?.watch(id) else { return }
    do {
      let value:CoreDecision=try await api.request(["api","decisions",String(id)])
      guard key==detailRequest, showingBriefings, !Task.isCancelled else { return }
      await refresh()
      guard key==detailRequest, !Task.isCancelled, briefings?.watch(id)==target,
            value.id==id, value.owner==target.owner, value.watchId==target.watchId, value.choice=="digest" else { return }
      focusDecision=value
    } catch {
      guard key==detailRequest else { return }
      await refresh()
    }
  }
  func refresh() async {
    let key = UUID()
    listRequest = key
    do {
      if showingBriefings {
        let result:BriefingPage=try await api.request(["api","briefings"])
        guard listRequest==key, !Task.isCancelled else { return }
        briefings=result; failed=false
        if let decision=focusDecision, result.watch(decision.id)==nil { close() }
        if let item=detail {
          if let visible=result.items.first(where:{$0.id==item.id && $0.owner==item.owner && $0.project==item.project}) {
            if visible.actionVersion != item.actionVersion { close() }
          } else { close() }
        }
        return
      }
      let result: LedgerPage = try await api.request(["api","ledger"])
      guard listRequest == key, !Task.isCancelled else { return }
      guard Set(result.items.map(\.id)).count == result.items.count else { throw CoreError.badResponse }
      // Rules are optional: an older Core without the rule API keeps the ledger readable.
      let ruleList:RuleList?=try? await api.request(["api","rules"])
      guard listRequest == key, !Task.isCancelled else { return }
      page = result; failed = false; rules = ruleList?.items ?? []
      if let id=ruleDetail, !rules.contains(where:{$0.id==id}) { close() }
      if let opening, !result.items.contains(where: { $0.id == opening }) { close() }
      if let selected = detail {
        if let fresh = result.items.first(where: { $0.id == selected.id }) {
          detail = fresh
          if fresh.actionVersion != nil && ["pending_me","waiting_other"].contains(fresh.state) {
            let selection=detailRequest
            let item:LedgerItem
            do { item = try await api.request(["api","obligations",fresh.id]) }
            catch {
              guard selection==detailRequest, listRequest==key, !Task.isCancelled else { return }
              throw error
            }
            guard selection==detailRequest, listRequest==key, !Task.isCancelled else { return }
            guard fresh.id==item.id, fresh.owner==item.owner, fresh.project==item.project else { throw CoreError.identityChanged }
            detail=item
          }
        }
        else { close() }
      }
    } catch {
      guard listRequest == key, !Task.isCancelled else { return }
      hide(); failed = true
    }
  }
  func apply(_ choice:LedgerChoice, item:LedgerItem, english:Bool) async {
    guard !saving, detail?.id == item.id, let version=item.actionVersion else { return }
    if case .reply(let token)=choice {
      guard detail?.actionVersion==version, detail?.owner==item.owner, detail?.project==item.project,
            detail?.offeredReplies.contains(where:{$0.token==token})==true else { return }
    }
    let key=detailRequest
    saving=true; actionError=nil
    defer { if detailRequest==key { saving=false } }
    do {
      let payload:Data
      if let pending, pending.id==item.id, pending.version==version, pending.choice==choice { payload=pending.payload }
      else {
        payload=try choice.payload(version:version)
        pending=(item.id,version,choice,payload)
      }
      let result: LedgerItem
      if case .reserve = choice {
        struct Reservation: Decodable { let state: String; let receipt: String? }
        let reply: Reservation = try await api.request(["api","obligations",item.id,"calendar-reservation"],body:payload)
        guard key == detailRequest else { return }
        guard reply.state == "confirmed", reply.receipt != nil else {
          actionError = english ? "Calendar result: " + reply.state : "日历回执状态为 " + reply.state
          return
        }
        result = try await api.request(["api","obligations",item.id])
      } else {
        result = try await api.request(["api","obligations",item.id,"actions"],body:payload)
      }
      guard key==detailRequest else { return }
      guard result.id==item.id, result.owner==item.owner, result.project==item.project else { throw CoreError.identityChanged }
      guard !Task.isCancelled else { return }
      listRequest=UUID(); pending=nil
      await refresh()
    } catch {
      guard key==detailRequest else { return }
      let failure=error as? CoreError
      if failure == .missing || failure == .identityChanged || failure == .forbidden { hide(); await refresh(); return }
      if failure == .badStatus(409) { pending=nil; await refresh() }
      guard key==detailRequest else { return }
      actionError=failure == .badStatus(409) ? (english ? "Item changed. Review its current state." : "事项已更新，请查看当前状态。") :
        (english ? "Could not confirm the change. Try again." : "暂时无法确认操作结果，可重试。")
    }
  }
  func open(_ id: String) async {
    close()
    let key = detailRequest
    guard let expected=visibleItems.first(where: { $0.id == id }) else { return }
    opening = id
    do {
      let item: LedgerItem = try await api.request(["api","obligations",id])
      guard detailRequest == key, !Task.isCancelled, item.id == id,
            visibleItems.contains(where: { $0.id == id }) else { return }
      guard item.owner==expected.owner, item.project==expected.project else { throw CoreError.identityChanged }
      detail = item
    } catch {
      guard detailRequest == key, !Task.isCancelled else { return }
      hide(); await refresh()
    }
  }
}
