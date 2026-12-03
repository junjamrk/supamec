import SwiftUI

struct EvidenceLabel: Decodable, Hashable {
  let zh: String
  let en: String
  func text(_ english: Bool) -> String { english ? en : zh }
}
enum EvidenceValue {
  case text(String), boolean(Bool), number(Double), instant(Int64)
}
struct ObservationField: Decodable {
  let key: String
  let label: EvidenceLabel
  let value: EvidenceValue
  enum Keys: String, CodingKey { case key, label, kind, value }
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: Keys.self)
    key = try values.decode(String.self, forKey: .key)
    label = try values.decode(EvidenceLabel.self, forKey: .label)
    switch try values.decode(String.self, forKey: .kind) {
    case "text": value = .text(try values.decode(String.self, forKey: .value))
    case "boolean": value = .boolean(try values.decode(Bool.self, forKey: .value))
    case "number": value = .number(try values.decode(Double.self, forKey: .value))
    case "instant": value = .instant(try values.decode(Int64.self, forKey: .value))
    default: throw CoreReadError.badResponse
    }
  }
}
struct HistoricalObservation: Decodable {
  let decisionId: Int
  let owner, project, ref, entity, capability, version: String
  let title: EvidenceLabel
  let asOf, observedAt, checkedAt, freshUntil: Int64
  let fields: [ObservationField]
}
struct ObservationInspector: View {
  let ref: String
  let decision: CoreDecision
  let api: CoreReadClient
  let english: Bool
  let onAccessLost: () async -> Void
  @State private var detail: HistoricalObservation?
  @State private var unavailable = false
  @Environment(\.locale) private var locale
  private var formatLocale: Locale {
    locale.language.languageCode?.identifier == (english ? "en" : "zh") ? locale : Locale(identifier: english ? "en" : "zh_Hans")
  }
  private func time(_ ms: Int64) -> String {
    Date(timeIntervalSince1970: Double(ms) / 1000).formatted(.dateTime.year().month().day().hour().minute().second()
      .locale(formatLocale))
  }
  private func fact(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: label).font(Theme.font(12)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(Theme.font(14)).foregroundStyle(Theme.ink)
        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
      .accessibilityElement(children: .combine)
  }
  private func display(_ value: EvidenceValue) -> String {
    switch value {
    case .text(let s): return s
    case .number(let n): return n.formatted(.number.precision(.significantDigits(1...17)).locale(formatLocale))
    case .boolean(let b): return english ? (b ? "Yes" : "No") : (b ? "是" : "否")
    case .instant(let ms): return time(ms)
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let item = detail {
        Text(verbatim: item.title.text(english)).font(Theme.font(17,.semibold))
          .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
        ForEach(item.fields, id: \.key) { field in fact(field.label.text(english), display(field.value)) }
        Divider()
        fact(english ? "Observed at" : "来源记录时间", time(item.observedAt))
        fact(english ? "Checked at" : "当时查证时间", time(item.checkedAt))
        fact(english ? "Decision time" : "判断时间", time(item.asOf))
        let valid = item.asOf < item.freshUntil
        fact(english ? "Freshness at decision time" : "判断时有效性", valid ?
          (english ? "Within the validity period" : "在有效期内") : (english ? "Expired" : "已过期"))
        fact(english ? "Valid until" : "有效期至", time(item.freshUntil))
        fact(english ? "Project" : "项目", item.project)
        fact(english ? "Source" : "查证来源", item.capability + " · v" + item.version)
        fact(english ? "Entity" : "业务对象", item.entity)
      } else if unavailable {
        Text(english ? "This record is unavailable." : "这条查证记录当前不可见。").font(Theme.font(13)).foregroundStyle(Theme.muted)
      } else { ProgressView(english ? "Checking access" : "正在核验").controlSize(.small) }
    }.task(id: ref) {
      detail = nil
      unavailable = false
      while !Task.isCancelled {
        do {
          let result = try await api.observation(ref, for: decision)
          guard !Task.isCancelled else { return }
          detail = result
          try await Task.sleep(nanoseconds: 15_000_000_000)
        } catch {
          guard !Task.isCancelled else { return }
          detail = nil
          unavailable = true
          if let access = error as? CoreReadError, [.missing,.forbidden,.identityChanged].contains(access) {
            await onAccessLost()
          }
          return
        }
      }
    }
  }
}
