import SwiftUI

/// One leaf of an owner rule. Core canonicalises and validates every predicate; the client only toggles proposed leaves.
struct RuleLeaf: Codable, Equatable, Hashable {
  enum Value: Codable, Equatable, Hashable {
    case one(String), many([String])
    init(from decoder: Decoder) throws {
      let c = try decoder.singleValueContainer()
      if let s = try? c.decode(String.self) { self = .one(s) } else { self = .many(try c.decode([String].self)) }
    }
    func encode(to encoder: Encoder) throws {
      var c = encoder.singleValueContainer()
      switch self { case .one(let s): try c.encode(s); case .many(let a): try c.encode(a) }
    }
  }
  let field, op: String
  let value: Value
  let scope: String?
}

struct RuleCondition: Decodable, Equatable, Identifiable {
  let leaf: RuleLeaf
  let label: String
  let selected: Bool
  var id: String { label + "/" + leaf.field + "/" + leaf.op }
}
struct RuleProposal: Decodable, Equatable {
  let origin, project: String
  let conditions: [RuleCondition]
}
struct RuleHit: Decodable, Equatable, Identifiable { let id, title, state: String }
struct RuleDryRun: Decodable, Equatable {
  let description: String
  let total, unknown: Int
  let expected, affected: [RuleHit]
  let blocked: String?
  let sample, proof: String
}
struct RuleSummary: Decodable, Equatable, Identifiable {
  let id, project, description, origin: String
  let version: Int
  let status: String
  let activatedAt, updatedAt: Int64
  let effects: Int
}
struct RuleList: Decodable { let items: [RuleSummary] }
struct RuleDetail: Decodable, Equatable {
  struct Item: Decodable, Equatable, Identifiable { let id, reason: String; let at: Int64; let title: String? }
  let rule: RuleSummary
  let items: [Item]
  let hidden: Int
}
struct RuleActivation: Decodable { let rule: RuleSummary; let ignored: [String] }

enum RuleBody {
  static func predicate(_ leaves: [RuleLeaf]) -> [String: Any] {
    ["all": leaves.map { leaf -> [String: Any] in
      var node: [String: Any] = ["field": leaf.field, "op": leaf.op]
      switch leaf.value { case .one(let s): node["value"] = s; case .many(let a): node["value"] = a }
      if let scope = leaf.scope { node["scope"] = scope }
      return node
    }]
  }
  static func json(_ value: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) }
}

/// Drafts one "以后这类不用管" rule from a ledger item. Each toggle re-runs the dry run; activation binds the shown proof.
@MainActor final class IgnoreRuleDraft: ObservableObject {
  @Published private(set) var proposal: RuleProposal?
  @Published var selected: Set<String> = []
  @Published private(set) var dryRun: RuleDryRun?
  @Published var confirmed: Set<String> = []
  @Published private(set) var checking = false
  @Published private(set) var saving = false
  @Published private(set) var failure: String?
  private var request = UUID()
  private var pending: (key: String, payload: Data)?
  let api: CoreReadClient
  let item: String
  init(api: CoreReadClient, item: String) { self.api = api; self.item = item }

  var leaves: [RuleLeaf] { proposal?.conditions.filter { selected.contains($0.id) }.map(\.leaf) ?? [] }
  var canActivate: Bool {
    guard let run = dryRun, run.blocked == nil, !checking, !saving, !leaves.isEmpty else { return false }
    return Set(run.affected.map(\.id)) == confirmed
  }

  func load(english: Bool) async {
    let key = UUID(); request = key
    do {
      let value: RuleProposal = try await api.request(["api","obligations",item,"rule"])
      guard key == request, value.origin == item else { return }
      proposal = value
      selected = Set(value.conditions.filter(\.selected).map(\.id))
      await check(english: english)
    } catch {
      guard key == request else { return }
      failure = english ? "This item cannot become a rule yet." : "这项暂时无法生成规则。"
    }
  }
  func toggle(_ condition: RuleCondition, english: Bool) async {
    if selected.contains(condition.id) { selected.remove(condition.id) } else { selected.insert(condition.id) }
    await check(english: english)
  }
  func check(english: Bool) async {
    let key = UUID(); request = key
    dryRun = nil; confirmed = []; failure = nil
    guard !leaves.isEmpty else { return }
    checking = true
    defer { if key == request { checking = false } }
    do {
      let body = try RuleBody.json(["origin": item, "predicate": RuleBody.predicate(leaves)])
      let value: RuleDryRun = try await api.request(["api","rules","dry-run"], body: body)
      guard key == request else { return }
      dryRun = value
    } catch {
      guard key == request else { return }
      failure = english ? "Could not check this rule. Try again." : "暂时无法干跑这条规则，可重试。"
    }
  }
  /// Returns the activation when Core accepted it. A 409 means the items moved since the dry run: run it again.
  func activate(english: Bool) async -> RuleActivation? {
    guard canActivate, let run = dryRun else { return nil }
    let key = request
    saving = true; failure = nil
    defer { saving = false }
    do {
      let digest = run.proof + "/" + confirmed.sorted().joined(separator: ",")
      let payload: Data
      if let pending, pending.key == digest { payload = pending.payload }
      else {
        payload = try RuleBody.json(["requestId": UUID().uuidString.lowercased(), "origin": item,
          "predicate": RuleBody.predicate(leaves), "proof": run.proof, "acknowledged": confirmed.sorted()])
        pending = (digest, payload)
      }
      let result: RuleActivation = try await api.request(["api","rules"], body: payload)
      guard key == request else { return nil }
      pending = nil
      return result
    } catch {
      guard key == request else { return nil }
      if (error as? CoreReadError) == .badStatus(409) {
        pending = nil
        await check(english: english)
        failure = english ? "Items changed. Review the dry run again." : "事项已变化，请重新核对干跑结果。"
      } else {
        failure = english ? "Could not confirm the rule. Try again." : "暂时无法确认规则是否启用，可重试。"
      }
      return nil
    }
  }
}

private func stateText(_ state: String, _ english: Bool) -> String {
  switch state {
  case "pending_me": return english ? "Needs me" : "需要我"
  case "waiting_other": return english ? "Waiting on others" : "等别人"
  case "snoozed": return english ? "Snoozed" : "已推迟"
  case "done": return english ? "Completed" : "已了结"
  case "ignored": return english ? "Ignored" : "已忽略"
  default: return state
  }
}

struct IgnoreRuleEditor: View {
  @StateObject private var draft: IgnoreRuleDraft
  let english: Bool
  let messageSize: CGFloat
  let done: (RuleActivation) -> Void
  init(api: CoreReadClient, item: String, english: Bool, messageSize: CGFloat, done: @escaping (RuleActivation) -> Void) {
    _draft = StateObject(wrappedValue: IgnoreRuleDraft(api: api, item: item))
    self.english = english; self.messageSize = messageSize; self.done = done
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func blockedText(_ code: String) -> String {
    switch code {
    case "example_missing": return t("条件不包含当前这项，请调整勾选。","These conditions do not include this item. Adjust them.")
    case "over_half": return t("条件命中了最近 7 天一半以上的事项，范围过大。","These conditions match more than half of the last 7 days. Narrow them.")
    default: return t("暂时不能启用这条规则。","This rule cannot be enabled.")
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(t("以后这类不用管","Ignore items like this")).font(Theme.font(messageSize, .semibold))
      Text(t("先看规则会影响哪些事项，确认后才生效。","Review what the rule affects. It only takes effect after you confirm."))
        .font(Theme.font(12)).foregroundStyle(Theme.muted)
      if let proposal = draft.proposal {
        Text(t("条件","Conditions")).font(Theme.font(13, .semibold))
        ForEach(proposal.conditions) { condition in
          Toggle(isOn: Binding(get: { draft.selected.contains(condition.id) },
                               set: { _ in Task { await draft.toggle(condition, english: english) } })) {
            Text(verbatim: condition.label).font(Theme.font(14)).fixedSize(horizontal: false, vertical: true)
          }.toggleStyle(.checkbox).disabled(draft.saving).accessibilityLabel(condition.label)
        }
      }
      if draft.checking { ProgressView().controlSize(.small) }
      if let run = draft.dryRun {
        Divider()
        Text(verbatim: run.description).font(Theme.font(14, .semibold)).fixedSize(horizontal: false, vertical: true)
        Text(verbatim: english ? "Dry run over \(run.total) items from the last 7 days" : "按最近 7 天的 \(run.total) 项干跑")
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
        if let code = run.blocked { Text(verbatim: blockedText(code)).font(Theme.font(13)).foregroundStyle(Theme.ink) }
        if run.sample == "small" { Text(t("最近 7 天事项较少，结果仅供参考。","Few items in the last 7 days. Treat this result with care.")).font(Theme.font(12)).foregroundStyle(Theme.muted) }
        if !run.expected.isEmpty {
          Text(verbatim: english ? "Already completed or ignored: \(run.expected.count)" : "同类已了结或已忽略 \(run.expected.count) 项")
            .font(Theme.font(13, .semibold))
          ForEach(run.expected) { hit in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text(verbatim: hit.title).font(Theme.font(13)).fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 4)
              Text(verbatim: stateText(hit.state, english)).font(Theme.font(12)).foregroundStyle(Theme.muted)
            }
          }
        }
        if run.affected.isEmpty {
          Text(t("不会影响任何待处理事项。","No open items are affected.")).font(Theme.font(13)).foregroundStyle(Theme.muted)
        } else {
          Text(verbatim: english ? "Open items that will also be ignored: \(run.affected.count). Confirm each one." :
            "会一并忽略的待处理事项 \(run.affected.count) 项，请逐条确认").font(Theme.font(13, .semibold))
          ForEach(run.affected) { hit in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Toggle(isOn: Binding(get: { draft.confirmed.contains(hit.id) },
                                   set: { on in if on { draft.confirmed.insert(hit.id) } else { draft.confirmed.remove(hit.id) } })) {
                Text(verbatim: hit.title).font(Theme.font(13)).fixedSize(horizontal: false, vertical: true)
              }.toggleStyle(.checkbox).disabled(draft.saving)
                .accessibilityLabel(t("确认忽略「","Confirm ignoring “")+hit.title+t("」","”"))
              Spacer(minLength: 4)
              Text(verbatim: stateText(hit.state, english)).font(Theme.font(12)).foregroundStyle(Theme.muted)
            }
          }
        }
        if run.unknown > 0 {
          Text(verbatim: english ? "\(run.unknown) items lack the needed details and will not be ignored." : "\(run.unknown) 项缺少所需信息，不会被忽略。")
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
      }
      if let failure = draft.failure { Text(verbatim: failure).font(Theme.font(12)).foregroundStyle(Theme.muted) }
      HStack(spacing: 14) {
        Button(t("启用规则","Enable rule")) {
          Task { if let result = await draft.activate(english: english) { done(result) } }
        }.foregroundStyle(draft.canActivate ? Theme.agent : Theme.muted).disabled(!draft.canActivate)
        if draft.saving { ProgressView().controlSize(.small) }
      }.font(Theme.font(13, .semibold))
    }.task { await draft.load(english: english) }
  }
}

@MainActor final class RuleDetailReader: ObservableObject {
  @Published private(set) var detail: RuleDetail?
  @Published private(set) var saving = false
  @Published private(set) var failure: String?
  private var pending: (kind: String, version: Int, payload: Data)?
  let api: CoreReadClient
  let id: String
  init(api: CoreReadClient, id: String) { self.api = api; self.id = id }
  func load() async -> Bool {
    do {
      let value: RuleDetail = try await api.request(["api","rules",id])
      guard value.rule.id == id else { return false }
      detail = value; return true
    } catch { detail = nil; return false }
  }
  func change(_ kind: String, english: Bool) async -> Bool {
    guard let rule = detail?.rule, !saving else { return false }
    saving = true; failure = nil
    defer { saving = false }
    do {
      let payload: Data
      if let pending, pending.kind == kind, pending.version == rule.version { payload = pending.payload }
      else {
        payload = try RuleBody.json(["requestId": UUID().uuidString.lowercased(), "baseVersion": rule.version])
        pending = (kind, rule.version, payload)
      }
      let _: RuleSummary = try await api.request(["api","rules",id,kind], body: payload)
      pending = nil
      return true
    } catch {
      if (error as? CoreReadError) == .badStatus(409) { pending = nil; _ = await load() }
      failure = english ? "Could not confirm the change. Try again." : "暂时无法确认操作结果，可重试。"
      return false
    }
  }
}

struct RuleDetailView: View {
  @StateObject private var reader: RuleDetailReader
  @State private var confirmDelete = false
  let english: Bool
  let messageSize: CGFloat
  let changed: () -> Void
  init(api: CoreReadClient, id: String, english: Bool, messageSize: CGFloat, changed: @escaping () -> Void) {
    _reader = StateObject(wrappedValue: RuleDetailReader(api: api, id: id))
    self.english = english; self.messageSize = messageSize; self.changed = changed
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func date(_ millis: Int64) -> String {
    Date(timeIntervalSince1970: Double(millis) / 1000)
      .formatted(.dateTime.year().month().day().hour().minute().locale(Locale(identifier: english ? "en" : "zh_CN")))
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let detail = reader.detail {
        Text(verbatim: detail.rule.description).font(Theme.font(messageSize, .semibold)).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
        Text(verbatim: (detail.rule.status == "active" ? t("启用于 ","Enabled ") : t("已停用 · 启用于 ","Disabled · enabled ")) + date(detail.rule.activatedAt))
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
        Text(verbatim: english ? "Ignored by this rule: \(detail.rule.effects)" : "这条规则已忽略 \(detail.rule.effects) 项").font(Theme.font(13, .semibold))
        ForEach(detail.items) { item in
          VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: item.title ?? t("当前不可见的事项","An item you can no longer view")).font(Theme.font(14)).textSelection(.enabled)
            Text(verbatim: (item.reason == "confirmed" ? t("启用时确认忽略 · ","Confirmed at enable · ") : t("规则启用后出现 · ","Appeared after enable · ")) + date(item.at))
              .font(Theme.font(12)).foregroundStyle(Theme.muted)
          }
        }
        if detail.rule.status == "active" {
          Text(t("停用后不再忽略新事项，已忽略的保持原样。","Disabling stops future matches. Items already ignored stay ignored."))
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        HStack(spacing: 14) {
          if detail.rule.status == "active" {
            Button(t("停用规则","Disable rule")) { Task { if await reader.change("disable", english: english) { _ = await reader.load(); changed() } } }
              .foregroundStyle(Theme.agent)
          }
          Button(t("删除规则","Delete rule")) { confirmDelete = true }.foregroundStyle(Theme.agent)
          if reader.saving { ProgressView().controlSize(.small) }
        }.font(Theme.font(13, .semibold)).disabled(reader.saving)
          .confirmationDialog(t("删除这条规则？","Delete this rule?"), isPresented: $confirmDelete) {
            Button(t("删除","Delete"), role: .destructive) { Task { if await reader.change("delete", english: english) { changed() } } }
          } message: { Text(t("删除后规则不再出现在列表中，已忽略的事项保持原样。","The rule leaves this list. Items already ignored stay ignored.")) }
        if let failure = reader.failure { Text(verbatim: failure).font(Theme.font(12)).foregroundStyle(Theme.muted) }
      } else { ProgressView().controlSize(.small) }
    }.task { if !(await reader.load()) { changed() } }
  }
}
