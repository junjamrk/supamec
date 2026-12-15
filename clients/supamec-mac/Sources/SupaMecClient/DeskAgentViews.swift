import SwiftUI

/// Compact sidebar row under "Agent 执行会话".
public struct DeskWorkerSidebarRow: View {
  let worker: DeskWorker
  let selected: Bool
  @ObservedObject var desk: DeskStore
  let action: () -> Void

  public init(worker: DeskWorker, selected: Bool, inbox: CoreInbox, action: @escaping () -> Void) {
    self.worker = worker
    self.selected = selected
    self.desk = inbox.desk
    self.action = action
  }

  public var body: some View {
    let status = desk.workerStatus(worker)
    Button(action: action) {
      HStack(spacing: 10) {
        DeskAssetAvatar(assetName: worker.assetName, label: worker.name, color: Theme.agent, size: 34)
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: worker.name).font(Theme.font(13.5, .semibold)).lineLimit(1)
          Text(verbatim: status.text).font(Theme.font(11.5))
            .foregroundStyle(status.running ? Theme.agent : Theme.muted).lineLimit(1)
        }
        Spacer()
      }
      .padding(.horizontal, 11).frame(height: 50)
      .background(selected ? Color.black.opacity(0.065) : .clear, in: RoundedRectangle(cornerRadius: 14))
      .overlay(alignment: .leading) {
        if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 10) }
      }
      .contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
}
