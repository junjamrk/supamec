import SwiftUI

/// Card chrome and small formatters shared by the screens that read typed Core routes.
struct CoreCardStyle: ViewModifier {
  func body(content: Content) -> some View {
    content
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.white, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
  }
}

extension View {
  func coreCard() -> some View { modifier(CoreCardStyle()) }
}

func coreCardHeader(_ title: String, loading: Bool, reload: @escaping () -> Void) -> some View {
  HStack {
    Text(verbatim: title).font(Theme.font(13, .bold))
    Spacer()
    Button(action: reload) {
      Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .semibold))
    }
    .buttonStyle(.borderless)
    .disabled(loading)
    .help("刷新")
  }
}

func coreRelativeTime(_ milliseconds: Int) -> String {
  Date(timeIntervalSince1970: Double(milliseconds) / 1000).formatted(.relative(presentation: .named))
}

func coreFailureText(_ error: Error) -> String {
  (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
}

struct CoreHintText: View {
  let text: String
  var body: some View {
    Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
  }
}
