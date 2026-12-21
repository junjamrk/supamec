import SwiftUI
import SupaMecAPI

/// Trust badge colours follow the web: trusted workers in the agent colour, sandboxed UI as a warning.
func nativeMarketTrust(_ value: String) -> NativeMarketPill? {
  switch value {
  case "trusted-worker": return NativeMarketPill(text: sessionText("settings_trust_worker"), color: Theme.agent)
  case "sandboxed-ui": return NativeMarketPill(text: sessionText("settings_trust_ui"), color: .orange)
  case "declarative": return NativeMarketPill(text: sessionText("package_trust_declarative"))
  case "data": return NativeMarketPill(text: sessionText("settings_trust_data"))
  default: return nil
  }
}

func nativeMarketLevel(_ raw: String) -> String {
  PutAutonomyBody.Level(rawValue: raw).undocumentedValue == nil ? sessionText("level_" + raw) : raw
}

func nativeMarketSensitivity(_ value: ApiSensitivity) -> String {
  switch value {
  case .normal: return sessionText("mac_settings_normal")
  case .l4: return sessionText("mac_settings_sensitive")
  case .unknown: return sessionText("mac_settings_unknown")
  case .undocumented(let raw): return raw
  }
}

@MainActor
struct NativeMarketHeading: View {
  let title: String
  var note: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(sessionText(title)).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
      if let note {
        Text(sessionText(note)).font(.callout).foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

@MainActor
struct NativeMarketGlyph: View {
  let symbol: String

  var body: some View {
    Image(systemName: symbol)
      .font(.system(size: 17, weight: .medium))
      .foregroundStyle(Color.accentColor)
      .frame(width: 34, height: 34)
      .background(Color.accentColor.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
      .accessibilityHidden(true)
  }
}

@MainActor
struct NativeMarketPill: View {
  let text: String
  var color: Color = .secondary

  var body: some View {
    HStack(spacing: 6) {
      if color != .secondary { Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true) }
      Text(verbatim: text).font(.caption.weight(.medium)).foregroundStyle(.primary)
    }
    .padding(.horizontal, 9).padding(.vertical, 4)
    .background(color.opacity(0.1), in: Capsule())
    .fixedSize(horizontal: false, vertical: true)
  }
}

extension View {
  @MainActor func nativeMarketCard() -> some View {
    padding(15)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Color(nsColor: .separatorColor), lineWidth: 0.5))
  }
}

@MainActor
struct NativeMarketRow<Actions: View>: View {
  let symbol: String
  let title: String
  var badge: NativeMarketPill? = nil
  var detail: String = ""
  var meta: String = ""
  var notice: String?
  @ViewBuilder let actions: () -> Actions

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .center, spacing: 14) {
        description.frame(minWidth: 230, maxWidth: .infinity, alignment: .leading)
        HStack(spacing: 8) { actions() }.fixedSize()
      }
      VStack(alignment: .leading, spacing: 12) {
        description
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) { actions() }.fixedSize()
          VStack(alignment: .leading, spacing: 8) { actions() }
        }
      }
    }
    .nativeMarketCard()
    .accessibilityElement(children: .contain)
  }

  private var description: some View {
    HStack(alignment: .top, spacing: 12) {
      NativeMarketGlyph(symbol: symbol)
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 8) {
          if let badge { badge }
          Text(verbatim: title).font(.headline).textSelection(.enabled)
        }
        if !detail.isEmpty { Text(verbatim: detail).font(.callout).foregroundStyle(.secondary) }
        if !meta.isEmpty {
          Text(verbatim: meta).font(.caption).foregroundStyle(Theme.muted)
            .lineLimit(3).help(meta).textSelection(.enabled)
        }
        if let notice {
          Text(verbatim: notice).font(.callout).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .accessibilityIdentifier("settings.source.triage")
        }
      }
      .fixedSize(horizontal: false, vertical: true)
    }
  }
}

@MainActor
struct NativeMarketFailure: View {
  let message: String
  var retry: (@MainActor () async -> Void)? = nil

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).accessibilityHidden(true)
      Text(verbatim: message).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      if let retry {
        Spacer(minLength: 0)
        Button(sessionText("tree_retry")) { Task { await retry() } }
      }
    }
    .font(.callout)
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
    .accessibilityElement(children: .contain)
  }
}

@MainActor
struct NativeMarketSheet<Content: View, Footer: View>: View {
  let title: String
  let busy: Bool
  let close: () -> Void
  @ViewBuilder let content: () -> Content
  @ViewBuilder let footer: () -> Footer

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(verbatim: title).font(.title3.bold()).accessibilityAddTraits(.isHeader)
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button(sessionText("settings_close"), action: close).keyboardShortcut(.cancelAction)
          .accessibilityIdentifier("settings.sheet.close")
      }
      .padding(18)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 14) { content() }
          .frame(maxWidth: .infinity, alignment: .leading).padding(18)
      }
      HStack(spacing: 10) { footer() }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.horizontal, 18).padding(.bottom, 18)
    }
    .frame(width: 540, height: 485)
    .buttonStyle(.bordered)
    .textFieldStyle(.roundedBorder)
    .disabled(busy)
    .interactiveDismissDisabled(busy)
  }
}
