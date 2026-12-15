import SwiftUI
import AppKit

struct LedgerItem: Decodable, Identifiable, Equatable {
  struct Evidence: Decodable, Equatable { let kind, ref: String }
  struct Entry: Decodable, Equatable {
    let state, occurredAt, reason: String
    let reasonEn: String?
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
  let actionVersion, actionAsOf, undoUntil: String?
  let until: Until?
  var sourceNames: [String:String]? = nil
  var waitingFor: String? = nil
  var calendarReservationAccount: String? = nil
  var dueAt: String? = nil
  var deadlineBasis: String? = nil
  let sourceTitle: EvidenceLabel?
  let id, state, conclusion, systemOfRecord: String
  let history: [Entry]
}
struct LedgerPage: Decodable {
  let pending_me, waiting_other, done_today, life: [LedgerItem]
  let snoozed: [LedgerItem]?
  let verificationIncomplete: Bool?
  var items: [LedgerItem] { pending_me + waiting_other + done_today + life + (snoozed ?? []) }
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
  let api: CoreReadClient
  init(_ api: CoreReadClient) { self.api = api }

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
      guard Set(result.items.map(\.id)).count == result.items.count else { throw CoreReadError.badResponse }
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
            guard fresh.id==item.id, fresh.owner==item.owner, fresh.project==item.project else { throw CoreReadError.identityChanged }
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
      guard result.id==item.id, result.owner==item.owner, result.project==item.project else { throw CoreReadError.identityChanged }
      guard !Task.isCancelled else { return }
      listRequest=UUID(); pending=nil
      await refresh()
    } catch {
      guard key==detailRequest else { return }
      let failure=error as? CoreReadError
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
      guard item.owner==expected.owner, item.project==expected.project else { throw CoreReadError.identityChanged }
      detail = item
    } catch {
      guard detailRequest == key, !Task.isCancelled else { return }
      hide(); await refresh()
    }
  }
}

public struct PersonalLedgerConversation: View {
  @ObservedObject private var ledger: LedgerReader
  @Environment(\.accessibilityReduceMotion) private var osReduceMotion
  @FocusState private var focus: String?
  @State private var selected: String?
  @State private var observation: String?
  @State private var active = true
  @State private var ruleEditor = false
  private let sourceRow: ((SourceMessage,CGFloat)->AnyView)?
  private let messageSize: CGFloat
  private let english, reduceMotion: Bool
  public init(inbox: CoreInbox, messageSize: CGFloat, english: Bool, reduceMotion: Bool, sourceRow: ((SourceMessage,CGFloat)->AnyView)? = nil) {
    self.sourceRow=sourceRow
    ledger = inbox.ledger; self.messageSize = messageSize; self.english = english; self.reduceMotion = reduceMotion
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func date(_ raw: String) -> String {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
    guard let date = format.date(from:raw) else { return raw }
    return date.formatted(.dateTime.year().month().day().hour().minute().locale(Locale(identifier:english ? "en" : "zh_CN")))
  }
  @ViewBuilder private func group(_ name: String, _ items: [LedgerItem]) -> some View {
    if !items.isEmpty {
      VStack(alignment:.leading,spacing:9) {
        Text(verbatim:name).font(Theme.font(13,.semibold)).foregroundStyle(Theme.muted)
        ForEach(items) { item in
          Button { selected = item.id; Task { await ledger.open(item.id) } } label: {
            HStack(spacing:8) {
              Text(verbatim:english ? item.conclusionEn ?? item.conclusion : item.conclusion).font(Theme.font(messageSize))
                .multilineTextAlignment(.leading)
              Spacer(minLength:4)
              Image(systemName:"chevron.right").font(.system(size:11,weight:.medium)).foregroundStyle(Theme.muted)
            }.padding(.horizontal,14).padding(.vertical,10)
              .background(Color(rgb:0xf5f5f7),in:RoundedRectangle(cornerRadius:12))
          }.focused($focus,equals:item.id)
        }
      }
    }
  }
  private func dismiss() {
    if ruleEditor { ruleEditor=false; focus="rule" }
    else if let ref=observation { observation=nil; focus=ref }
    else { ledger.close(); focus=selected }
  }
  public var body: some View {
    VStack(spacing:0) {
      ReaderHeader(title:ledger.showingBriefings ? t("个人简报","My briefings") : t("事项账本","My ledger"),subtitle:t("仅自己可见","Only visible to you")) {
        Button { ledger.toggleBriefings(); observation=nil; Task { await ledger.refresh() } } label: {
          HStack(spacing:5) {
            Image(systemName:ledger.showingBriefings ? "chevron.backward" : "text.book.closed").font(.system(size:12,weight:.medium))
            Text(ledger.showingBriefings ? t("账本","Ledger") : t("简报","Briefings")).font(Theme.font(13,.semibold))
          }.padding(.horizontal,12).frame(height:36).background(Color(rgb:0xf4f4f4),in:Capsule())
        }.accessibilityLabel(ledger.showingBriefings ? t("返回事项账本","Back to ledger") : t("个人简报","My briefings"))
          .help(ledger.showingBriefings ? t("返回事项账本","Back to ledger") : t("个人简报","My briefings"))
        Button { Task { await ledger.refresh() } } label: {
          Image(systemName:"arrow.clockwise").font(.system(size:15,weight:.medium))
            .frame(width:38,height:38).background(Color(rgb:0xf4f4f4),in:Circle())
        }.accessibilityLabel(t("刷新事项","Refresh items")).help(t("刷新事项","Refresh items"))
      }
      ZStack(alignment:.topTrailing) {
        InboxScroll {
          VStack(alignment:.leading,spacing:14) {
            if ledger.showingBriefings {
              if let result=ledger.briefings {
                ForEach(result.windows) { window in
                  VStack(alignment:.leading,spacing:3) {
                    Text(verbatim:window.stamp(window.slot,english:english)).font(Theme.font(15,.semibold))
                    Text(verbatim:window.stamp(window.since,english:english)+" – "+window.stamp(window.cut,english:english)+" · "+window.timeZone)
                      .font(Theme.font(12)).foregroundStyle(Theme.muted)
                  }
                  group(t("新增","Added"),window.items.filter{$0.group=="added"}.map(\.item))
                  group(t("升级","Escalated"),window.items.filter{$0.group=="escalated"}.map(\.item))
                  group(t("已了结","Completed"),window.items.filter{$0.group=="completed"}.map(\.item))
                  if !window.watches.isEmpty {
                    Text(t("本人关注","My watches")).font(Theme.font(13,.semibold)).foregroundStyle(Theme.muted)
                    ForEach(window.watches,id:\.id) { watch in
                      Button { Task { await ledger.openWatch(watch.id) } } label: {
                        HStack {
                          Text(verbatim:watch.reason).multilineTextAlignment(.leading).font(Theme.font(messageSize))
                          Spacer(minLength:4)
                          Image(systemName:"chevron.right").font(.system(size:11,weight:.medium)).foregroundStyle(Theme.muted)
                        }.padding(.horizontal,14).padding(.vertical,10).background(Color(rgb:0xf5f5f7),in:RoundedRectangle(cornerRadius:12))
                      }
                    }
                  }
                }
                if result.windows.isEmpty { Text(t("暂无简报","No briefings yet")) }
              } else if ledger.failed { Text(t("暂时无法读取简报","Briefings unavailable")) }
              else { ProgressView().controlSize(.small) }
            } else if let page = ledger.page {
              if let notice=ledger.notice { Text(verbatim:notice).font(Theme.font(13)).foregroundStyle(Theme.muted).fixedSize(horizontal:false,vertical:true) }
              group(t("需要我","Needs me"),page.pending_me)
              group(t("等别人","Waiting on others"),page.waiting_other)
              group(t("已推迟","Snoozed"),page.snoozed ?? [])
              group(t("今天已了结","Completed today"),page.done_today)
              group(t("生活","Personal"),page.life)
              if !ledger.rules.isEmpty {
                VStack(alignment:.leading,spacing:9) {
                  Text(t("我的规则","My rules")).font(Theme.font(13,.semibold)).foregroundStyle(Theme.muted)
                  ForEach(ledger.rules) { rule in
                    Button { ledger.openRule(rule.id) } label: {
                      HStack(spacing:8) {
                        VStack(alignment:.leading,spacing:3) {
                          Text(verbatim:rule.description).font(Theme.font(messageSize)).multilineTextAlignment(.leading)
                          Text(verbatim:(rule.status=="active" ? "" : t("已停用 · ","Disabled · "))+(english ? "Ignored \(rule.effects)" : "已忽略 \(rule.effects) 项"))
                            .font(Theme.font(12)).foregroundStyle(Theme.muted)
                        }
                        Spacer(minLength:4)
                        Image(systemName:"chevron.right").font(.system(size:11,weight:.medium)).foregroundStyle(Theme.muted)
                      }.padding(.horizontal,14).padding(.vertical,10)
                        .background(Color(rgb:0xf5f5f7),in:RoundedRectangle(cornerRadius:12))
                    }.focused($focus,equals:"rule/"+rule.id)
                  }
                }
              }
              if page.verificationIncomplete == true { Text(t("部分事项暂时无法查证","Some items could not be verified")) }
              else if page.items.isEmpty { Text(t("暂无事项","No items")) }
            } else if ledger.failed { Text(t("暂时无法读取账本","Ledger unavailable")) }
            else { ProgressView().controlSize(.small) }
          }.font(Theme.font(14)).foregroundStyle(Theme.ink).padding(.horizontal,24).padding(.vertical,16)
            .frame(maxWidth:.infinity,alignment:.leading)
        }
        if let decision=ledger.focusDecision {
          BriefingReason(decision:decision,api:ledger.api,english:english) { ledger.close() }.id(decision.id)
        }
        if let id=ledger.ruleDetail {
          ScrollView {
            VStack(alignment:.leading,spacing:14) {
              HStack {
                Text(t("规则详情","Rule details")).font(Theme.font(15,.bold))
                Spacer()
                Button { ledger.close(); focus="rule/"+id } label: { Image(systemName:"xmark").font(.system(size:13,weight:.semibold)).frame(width:32,height:32) }
                  .accessibilityLabel(t("关闭规则详情","Close rule details")).help(t("关闭规则详情","Close rule details"))
                  .keyboardShortcut(.cancelAction).focused($focus,equals:"close")
              }
              RuleDetailView(api:ledger.api,id:id,english:english,messageSize:messageSize) { Task { await ledger.refresh() } }.id(id)
            }.padding(18).frame(maxWidth:.infinity,alignment:.leading)
          }.modifier(ReaderInspectorStyle())
            .transition(.move(edge:.trailing).combined(with:.opacity))
        }
        if let item = ledger.detail {
          ScrollView {
            VStack(alignment:.leading,spacing:14) {
              HStack {
                Text(ruleEditor ? t("新建规则","New rule") : observation==nil ? t("事项详情","Item details") : item.systemOfRecord=="chat" ? t("消息原文","Original message") : t("业务查证","Business evidence")).font(Theme.font(15,.bold))
                Spacer()
                Button(action:dismiss) { Image(systemName:observation==nil && !ruleEditor ? "xmark" : "chevron.backward").font(.system(size:13,weight:.semibold)).frame(width:32,height:32) }
                  .accessibilityLabel(observation==nil && !ruleEditor ? t("关闭详情","Close details") : t("返回事项详情","Back to item details"))
                  .help(observation==nil && !ruleEditor ? t("关闭详情","Close details") : t("返回事项详情","Back to item details"))
                  .keyboardShortcut(.cancelAction).focused($focus,equals:"close")
              }
              if ruleEditor {
                IgnoreRuleEditor(api:ledger.api,item:item.id,english:english,messageSize:messageSize) { result in
                  ruleEditor=false
                  Task { await ledger.ruleEnabled(result,english:english) }
                }.id(item.id+"/rule")
              } else if let ref=observation, item.systemOfRecord=="chat", item.history.contains(where:{ $0.evidence?.contains(where:{$0.ref==ref})==true }) {
                LedgerMessageInspector(api:ledger.api,item:item,ref:ref,english:english,row:sourceRow)
                  .id(item.id+"/"+ref)
              } else if let ref=observation,let entry=item.history.first(where: { $0.evidence?.contains(where: { $0.kind=="observation" && $0.ref==ref })==true }) {
                ObservationInspector(ref:ref,subject:.obligation(item,entry),api:ledger.api,english:english) {
                  observation=nil; ledger.hide(); await ledger.refresh()
                }
              } else {
                Text(verbatim:english ? item.conclusionEn ?? item.conclusion : item.conclusion)
                  .font(Theme.font(messageSize,.semibold)).textSelection(.enabled)
                Text(verbatim:item.sourceTitle?.text(english) ?? item.systemOfRecord).font(Theme.font(12)).foregroundStyle(Theme.muted)
                if item.systemOfRecord=="chat", item.state != "done", let due=item.dueAt {
                  Text(verbatim:(item.deadlineBasis=="next_day_end" ? t("预计期限（次日下班）","Estimated due (end of next day)") : t("约定时间","Due"))+" · "+date(due)).font(Theme.font(13)).foregroundStyle(Theme.muted)
                }
                if item.actionVersion != nil && ["pending_me","waiting_other","snoozed"].contains(item.state) {
                  LedgerActionMenu(item:item,english:english,saving:ledger.saving) { choice in
                    Task { await ledger.apply(choice,item:item,english:english) }
                  }
                  if let error=ledger.actionError { Text(verbatim:error).font(Theme.font(12)).foregroundStyle(Theme.muted) }
                  Button { ruleEditor=true; focus="close" } label: {
                    HStack(spacing:4) {
                      Text(t("以后这类不用管…","Ignore items like this…"))
                      Image(systemName:"chevron.right").font(.system(size:9,weight:.semibold))
                    }.font(Theme.font(12,.semibold)).foregroundStyle(Theme.agent)
                  }.focused($focus,equals:"rule").disabled(ledger.saving)
                }
                Text(t("状态历史","State history")).font(Theme.font(13,.semibold))
                ForEach(Array(item.history.reversed().enumerated()), id:\.offset) { _, entry in
                  VStack(alignment:.leading,spacing:4) {
                    Text(verbatim:english ? entry.reasonEn ?? entry.reason : entry.reason).font(Theme.font(14)).textSelection(.enabled)
                    Text(verbatim:date(entry.occurredAt)).font(Theme.font(12)).foregroundStyle(Theme.muted)
                    if item.owner != nil && item.project != nil {
                      ForEach(entry.evidence?.filter { $0.kind=="observation" || (item.systemOfRecord=="chat" && ["event","reply"].contains($0.kind)) } ?? [],id:\.ref) { evidence in
                        Button { observation=evidence.ref; focus="close" } label: {
                          HStack(spacing:4) {
                            if let room=item.sourceNames?[evidence.ref] {
                              Text(verbatim:english ? "View original in "+room : "查看「"+room+"」原文")
                            } else {
                              Text(item.systemOfRecord=="chat" ? t("查看消息原文","View original message") : t("查看当时查证","View recorded evidence"))
                            }
                            Image(systemName:"chevron.right").font(.system(size:9,weight:.semibold))
                          }.font(Theme.font(12,.semibold)).foregroundStyle(Theme.agent)
                        }.focused($focus,equals:evidence.ref)
                      }
                    }
                  }
                }
              }
            }.padding(18).frame(maxWidth:.infinity,alignment:.leading)
          }.modifier(ReaderInspectorStyle())
            .transition(.move(edge:.trailing).combined(with:.opacity))
        }
      }
    }.buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .animation(osReduceMotion || reduceMotion ? nil : .easeOut(duration:0.22),value:ledger.detail != nil)
      .onChange(of:ledger.detail?.history) { history in
        if let ref=observation, history?.contains(where: { $0.evidence?.contains(where: { $0.ref==ref })==true }) != true { observation=nil }
      }
      .onChange(of:ledger.detail?.id) { observation=nil; ruleEditor=false; if $0 != nil { focus = "close" } }
      .onReceive(NotificationCenter.default.publisher(for:NSApplication.didResignActiveNotification)) { _ in
        active = false; observation=nil; ledger.hide()
      }.onReceive(NotificationCenter.default.publisher(for:NSApplication.didBecomeActiveNotification)) { _ in active = true }
      .task(id:active) {
        guard active else { return }
        while !Task.isCancelled {
          await ledger.refresh()
          do { try await Task.sleep(nanoseconds:30_000_000_000) } catch { return }
        }
      }.onDisappear { ledger.hide() }
  }
}
