import SwiftUI

struct KnowledgeVersion: Decodable, Equatable {
  struct Source: Decodable, Equatable {
    let kind: String
    let ref: String
    let version: String
    let anchor: String
  }
  let id: String
  let revision: Int
  let project: String
  let subject: String
  let value: String
  let source: Source
  let validFrom: Int64
  let validTo: Int64?
  let recordedAt: Int64
}

enum DurationUnit: Int, CaseIterable {
  case hours = 3_600_000, minutes = 60_000, seconds = 1000, milliseconds = 1

  static func best(for value: String) -> DurationUnit {
    guard let ms = Int(value), ms >= 0 else { return .milliseconds }
    return allCases.first { ms % $0.rawValue == 0 } ?? .milliseconds
  }
  func label(_ english: Bool) -> String {
    switch self {
    case .hours: return english ? "hours" : "小时"
    case .minutes: return english ? "minutes" : "分钟"
    case .seconds: return english ? "seconds" : "秒"
    case .milliseconds: return english ? "ms" : "毫秒"
    }
  }
  func wireValue(_ input: String) -> String? {
    let digits = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !digits.isEmpty, digits.utf8.allSatisfy({ (48...57).contains($0) }), let n = Int(digits),
          n <= 9_007_199_254_740_991 / rawValue else { return nil }
    return String(n * rawValue)
  }
  func display(_ value: String) -> String {
    guard let ms = Int(value), ms % rawValue == 0 else { return value }
    return String(ms / rawValue)
  }
}

struct KnowledgeCorrectionEditor: View {
  private enum Mode { case viewing, editing, reviewing }
  let version: KnowledgeVersion
  let valueKind: String
  let suggested: String?
  let canEdit: Bool
  let english: Bool
  let onSubmit: (String) -> Void
  let isSaving: Bool
  var documentState: String? = nil
  var excerpt: DocumentExcerpt? = nil
  var visibleExcerpt: DocumentExcerpt? = nil
  var checkingExcerpt = false
  var toggleExcerpt: () -> Void = {}
  @State private var mode: Mode = .viewing
  @State private var draft = ""
  @State private var unit = DurationUnit.hours
  @FocusState private var isEditorFocused: Bool
  @Environment(\.locale) private var locale

  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private var duration: Bool { valueKind == "duration_ms" }
  private var proposedValue: String? {
    if duration { return unit.wireValue(draft) }
    guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, draft.utf16.count <= 4096 else { return nil }
    return draft
  }
  static func display(_ value: String, kind: String, english: Bool) -> String {
    guard kind == "duration_ms" else { return value }
    let best = DurationUnit.best(for: value)
    return best.display(value) + " " + best.label(english)
  }
  private func display(_ value: String) -> String { Self.display(value, kind: valueKind, english: english) }
  private func date(_ millis: Int64) -> String {
    let language = english ? Locale(identifier: "en") :
      (locale.language.languageCode?.identifier == "zh" ? locale : Locale(identifier: "zh_CN"))
    return Date(timeIntervalSince1970: Double(millis) / 1000)
      .formatted(.dateTime.year().month().day().hour().minute().locale(language))
  }
  private var sourceID: String { version.source.ref + " · " + version.source.version + " · " + version.source.anchor }
  static func displayedRevision(_ id: String) -> String {
    if [40, 64].contains(id.utf8.count), id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) {
      return String(id.prefix(12))
    }
    return id
  }

  private func fact(_ title: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: title).font(Theme.font(12)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(Theme.font(14)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }
  }
  private func beginEditing() {
    guard canEdit && !isSaving else { return }
    let initial = suggested ?? version.value
    unit = .best(for: initial)
    draft = duration ? unit.display(initial) : initial
    mode = .editing
  }
  private func beginReviewing() {
    guard let proposedValue, proposedValue != version.value, canEdit && !isSaving else { return }
    isEditorFocused = false
    mode = .reviewing
  }
  private func confirm() {
    guard mode == .reviewing, canEdit, !isSaving, let proposedValue, proposedValue != version.value else { return }
    onSubmit(proposedValue)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      fact(t("项目与事项", "Project and subject"), version.project + " · " + version.subject)
      switch documentState {
      case "ambiguous": fact(t("此版本的约定","Agreement in this revision"),t("条款待核对，已暂停采用","Unclear wording. This agreement is on hold."))
      case "absent": fact(t("此版本的约定","Agreement in this revision"),t("此版本已移除约定","This version removed the agreement."))
      case "candidate": fact(t("待核对的条款","Candidate agreement"),display(version.value))
      default: fact(t("此版本的约定", "Agreement in this revision"),display(version.value))
      }
      if version.source.kind == "observation" && version.source.ref == "host:owner-correction" {
        fact(t("来源", "Source"), t("本人确认的更正", "Owner-confirmed correction"))
        DisclosureGroup(t("来源标识", "Source reference")) {
          Text(verbatim: sourceID).font(Theme.font(12)).foregroundStyle(Theme.muted).textSelection(.enabled)
        }.font(Theme.font(12))
      } else if let excerpt {
        fact(t("来源", "Source"), version.source.ref)
        Button(action: toggleExcerpt) {
          Label(t("查看文档原文", "Document excerpt"), systemImage: visibleExcerpt == nil ? "chevron.forward" : "chevron.down")
            .font(Theme.font(13, .semibold)).foregroundStyle(Theme.agent)
        }.buttonStyle(.plain)
          .accessibilityValue(visibleExcerpt == nil ? t("已折叠","Collapsed") : t("已展开","Expanded"))
        if checkingExcerpt { ProgressView().controlSize(.small) }
        if let passage = visibleExcerpt {
          VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: passage.heading + " · " + excerpt.lineRange(english: english))
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
            Text(verbatim: passage.text).font(Theme.font(14)).foregroundStyle(Theme.ink)
            Text(verbatim: t("版本 · ", "Version · ") + Self.displayedRevision(version.source.version)).font(Theme.font(12)).foregroundStyle(Theme.muted)
              .help(version.source.version)
              .accessibilityLabel(t("文档版本","Document version") + " " + version.source.version)
              .contextMenu {
                Button(t("复制完整版本号","Copy full revision")) {
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(version.source.version,forType:.string)
                }
              }
          }.frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
      } else {
        fact(t("来源", "Source"), sourceID)
      }
      let validity = date(version.validFrom) + (version.validTo.map { " – " + date($0) } ?? "")
      Text(t("生效时间 ", "Effective ") + validity).font(Theme.font(12)).foregroundStyle(Theme.muted)
      if canEdit {
        Divider()
        switch mode {
        case .viewing:
          Button(t("更正这条知识", "Correct this agreement"), action: beginEditing)
            .foregroundStyle(Theme.agent)
        case .editing:
          HStack {
            TextField(t("新值", "New value"), text: $draft).textFieldStyle(.roundedBorder)
              .focused($isEditorFocused).onAppear { isEditorFocused = true }
            if duration {
              Picker(t("单位", "Unit"), selection: $unit) {
                ForEach(DurationUnit.allCases, id: \.self) { item in Text(item.label(english)).tag(item) }
              }.labelsHidden().fixedSize()
            }
          }
          HStack(spacing: 14) {
            Button(t("取消", "Cancel")) { mode = .viewing }
            Button(t("核对修改", "Review change"), action: beginReviewing)
              .foregroundStyle(Theme.agent).disabled(proposedValue == nil || proposedValue == version.value)
          }
        case .reviewing:
          if let value = proposedValue { fact(t("更正为", "Proposed agreement"), display(value)) }
          HStack(spacing: 14) {
            Button(t("返回编辑", "Back to edit")) { mode = .editing }
            Button(t("确认更正", "Confirm correction"), action: confirm).foregroundStyle(Theme.agent)
          }.disabled(isSaving)
          if isSaving { ProgressView().controlSize(.small) }
        }
      }
    }.font(Theme.font(13, .semibold))
  }
}
