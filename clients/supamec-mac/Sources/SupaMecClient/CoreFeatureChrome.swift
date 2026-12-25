import SwiftUI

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
