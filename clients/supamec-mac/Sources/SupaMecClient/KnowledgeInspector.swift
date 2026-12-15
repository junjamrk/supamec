import Foundation
import SwiftUI

struct KnowledgeDetail: Decodable {
  let version: KnowledgeVersion
  let excerpt: DocumentExcerpt?
  let documentState: String?
  let valueKind: String
  let previousRevision: Int?
  let currentRevision: Int?
  let canEdit: Bool
}
struct DocumentExcerpt: Decodable, Equatable {
  let heading, text: String
  let startLine, endLine: Int
  func lineRange(english: Bool) -> String {
    if startLine == endLine { return english ? "Line \(startLine)" : "第 \(startLine) 行" }
    return english ? "Lines \(startLine)–\(endLine)" : "第 \(startLine)–\(endLine) 行"
  }
}
struct KnowledgeEdit: Encodable {
  let baseRevision: Int
  let value: String
  let requestId: UUID
}
struct KnowledgeReceipt: Decodable {
  struct Impact: Decodable {
    let watches: [String]
    let decisions: [Int]
    let drafts: [String]
  }
  let version: KnowledgeVersion
  let impact: Impact
}
struct KnowledgeReference: Hashable {
  let id: String
  let revision: Int

  init?(_ ref: String) {
    guard let separator = ref.lastIndex(of: "@"), separator != ref.startIndex else { return nil }
    let number = ref[ref.index(after: separator)...]
    guard let revision = Int(number), revision > 0, revision <= 9_007_199_254_740_991,
          String(revision) == number else { return nil }
    self.id = String(ref[..<separator])
    self.revision = revision
  }
}

@MainActor
final class KnowledgeInspection: ObservableObject {
  let reference: KnowledgeReference
  private let api: CoreReadClient
  @Published private(set) var detail: KnowledgeDetail?
  @Published private(set) var receipt: KnowledgeReceipt?
  @Published private(set) var error: CoreReadError?
  @Published private(set) var loading = false
  @Published private(set) var visibleExcerpt: DocumentExcerpt?
  @Published private(set) var checkingExcerpt = false
  private var excerptGeneration = UUID()
  @Published private(set) var saving = false
  @Published private(set) var conflictedValue: String?
  private var generation = UUID()
  private var pending: (base: Int, value: String, key: UUID)?

  init(reference: KnowledgeReference, api: CoreReadClient) {
    self.reference = reference
    self.api = api
  }
  func clear() {
    generation = UUID()
    hideExcerpt()
    detail = nil
    error = nil
    receipt = nil
    pending = nil
    conflictedValue = nil
    loading = false
    saving = false
  }
  func hideExcerpt() {
    excerptGeneration = UUID()
    visibleExcerpt = nil
    checkingExcerpt = false
  }
  func toggleExcerpt() async {
    guard visibleExcerpt == nil, !checkingExcerpt else { hideExcerpt(); return }
    guard let version = detail?.version, detail?.excerpt != nil else { return }
    hideExcerpt()
    let turn = excerptGeneration
    checkingExcerpt = true
    defer { if turn == excerptGeneration { checkingExcerpt = false } }
    do {
      let fresh = try await api.knowledge(version.id, revision: version.revision)
      guard turn == excerptGeneration, !Task.isCancelled else { return }
      guard fresh.version.project == version.project, fresh.version.source == version.source else { throw CoreReadError.identityChanged }
      detail = fresh
      visibleExcerpt = fresh.excerpt
      error = nil
    } catch {
      guard turn == excerptGeneration else { return }
      let failure = error as? CoreReadError ?? .badResponse
      if [.missing,.forbidden,.identityChanged].contains(failure) { clear() }
      self.error = failure
    }
  }
  func load(current: Bool = false, revision: Int? = nil) async {
    let proposed = current ? conflictedValue : nil
    clear()
    let turn = generation
    loading = true
    defer { if generation == turn { loading = false } }
    do {
      let result = try await api.knowledge(reference.id, revision: current ? nil : (revision ?? reference.revision))
      guard generation == turn, !Task.isCancelled else { return }
      detail = result
      conflictedValue = proposed
    } catch {
      guard generation == turn, !Task.isCancelled else { return }
      self.error = error as? CoreReadError ?? .badResponse
    }
  }
  func save(_ value: String) async {
    guard let detail, detail.canEdit, !loading, !saving, receipt == nil, error != .badStatus(409) else { return }
    let turn = generation
    let key: UUID
    if let edit = pending, edit.base == detail.version.revision, edit.value == value { key = edit.key }
    else { key = UUID() }
    pending = (detail.version.revision, value, key)
    error = nil
    saving = true
    defer { if generation == turn { saving = false } }
    do {
      let result = try await api.correct(detail.version, value: value, requestId: key)
      guard generation == turn, !Task.isCancelled else { return }
      conflictedValue = nil
      receipt = result
      pending = nil
    } catch {
      guard generation == turn, !Task.isCancelled else { return }
      let failure = error as? CoreReadError ?? .badResponse
      if failure == .badStatus(409) { conflictedValue = value }
      if [.missing, .forbidden, .identityChanged].contains(failure) { clear() }
      self.error = failure
    }
  }
}

struct KnowledgeInspector: View {
  @StateObject private var model: KnowledgeInspection
  let english: Bool
  @MainActor init(_ ref: KnowledgeReference, api: CoreReadClient, english: Bool) {
    _model = StateObject(wrappedValue: KnowledgeInspection(reference: ref, api: api))
    self.english = english
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func impacted(_ label: String, _ refs: [String]) -> some View {
    Text(verbatim: label + " · " + (refs.isEmpty ? "0" : refs.joined(separator: "、")))
      .font(Theme.font(12)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if model.loading { ProgressView().controlSize(.small) }
      if let detail = model.detail {
        Text(t("知识版本", "Knowledge revision") + " · v" + String(detail.version.revision))
          .font(Theme.font(15, .bold))
        KnowledgeCorrectionEditor(version: detail.version, valueKind: detail.valueKind, suggested: model.conflictedValue,
          canEdit: detail.canEdit && model.receipt == nil && model.error != .badStatus(409),
          english: english, onSubmit: { value in Task { await model.save(value) } }, isSaving: model.saving,
          documentState: detail.documentState, excerpt: detail.excerpt, visibleExcerpt: model.visibleExcerpt, checkingExcerpt: model.checkingExcerpt,
          toggleExcerpt: { Task { await model.toggleExcerpt() } })
          .id(detail.version.revision)
        if let receipt = model.receipt {
          Text(t("已保存", "Saved") + " · v" + String(receipt.version.revision)).font(Theme.font(14, .semibold))
          DisclosureGroup(t("可见的影响", "Visible changes")) {
            VStack(alignment: .leading, spacing: 6) {
              impacted(t("重新判断的关注项", "Watches to reevaluate"), receipt.impact.watches)
              impacted(t("引用旧版的判断", "Decisions citing the earlier revision"), receipt.impact.decisions.map(String.init))
              impacted(t("待复核草稿", "Drafts to review"), receipt.impact.drafts)
            }.padding(.top, 5)
          }.font(Theme.font(13)).foregroundStyle(Theme.muted)
        }
        if let proposed = model.conflictedValue, model.error == .badStatus(409) {
          Text(t("未提交的修改", "Unsubmitted change") + " · " + KnowledgeCorrectionEditor.display(proposed, kind: detail.valueKind, english: english))
            .font(Theme.font(13))
        }
        if let previous = detail.previousRevision {
          Button(t("查看上一版", "View previous revision") + " · v" + String(previous)) {
            Task { await model.load(revision: previous) }
          }.font(Theme.font(13)).foregroundStyle(Theme.agent)
        }
        if model.receipt != nil || model.error == .badStatus(409) || detail.currentRevision.map({ $0 != detail.version.revision }) == true {
          Button(t("查看当前版本", "View current revision")) { Task { await model.load(current: true) } }
            .font(Theme.font(13, .semibold)).foregroundStyle(Theme.agent)
        }
      }
      if let error = model.error {
        Text(verbatim: error.localizedDescription).font(Theme.font(13)).foregroundStyle(Theme.muted)
        if model.detail == nil {
          Button(t("重读引用版本", "Reload cited revision")) { Task { await model.load() } }.font(Theme.font(13))
        }
      }
    }.task { await model.load() }.onDisappear { model.clear() }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in model.hideExcerpt() }
  }
}
