import AppKit
import SwiftUI

enum LiveAvatarKind: String { case user, chat, me }

extension AccountControls {
  fileprivate func avatarRequest(_ suffix: String, items: [URLQueryItem]) async throws -> (Data, Int) {
    throw unavailable
  }

  func avatarProfile(accountID: String) async throws -> String { throw unavailable }
}

@MainActor final class LiveAvatarCache {
  struct Result {
    let image: NSImage?
    let retry: Bool
  }
  static let shared = LiveAvatarCache()
  private struct Entry {
    let value: Result
    let validUntil: Date
  }
  private var images: [String: Entry] = [:]
  private struct Pending {
    let generation: UUID
    let task: Task<Result, Never>
    var observers: Set<UUID>
  }
  private var loading: [String: Pending] = [:]

  private func image(
    _ key: String, api: AccountControls, kind: LiveAvatarKind, id: String, accountID: String
  ) async -> Result {
    if let cached = images[key], cached.validUntil > Date() { return cached.value }
    let observer = UUID()
    let pending: Pending
    if var existing = loading[key] {
      existing.observers.insert(observer)
      pending = existing
    } else {
      let request = Task<Result, Never> {
        let items = [
          URLQueryItem(name: "account", value: accountID),
          URLQueryItem(name: "kind", value: kind.rawValue), URLQueryItem(name: "id", value: id),
        ]
        guard let (data, status) = try? await api.avatarRequest("api/avatar", items: items)
        else { return Result(image: nil, retry: true) }
        if status != 200 {
          return Result(image: nil, retry: status >= 500 || status == 429 || status == 408)
        }
        let image = data.count < 200_000 ? NSImage(data: data) : nil
        return Result(image: image, retry: image == nil)
      }
      pending = Pending(generation: UUID(), task: request, observers: [observer])
    }
    loading[key] = pending
    let generation = pending.generation
    let value = await withTaskCancellationHandler {
      await pending.task.value
    } onCancel: {
      Task { @MainActor in self.leave(key, generation: generation, observer: observer) }
    }
    guard loading[key]?.generation == generation else { return value }
    loading[key] = nil
    if images.count >= 180,
      let oldest = images.min(by: { $0.value.validUntil < $1.value.validUntil })
    {
      images.removeValue(forKey: oldest.key)
    }
    let ttl: TimeInterval = value.image != nil ? 900 : (value.retry ? 1 : 90)
    images[key] = .init(value: value, validUntil: Date().addingTimeInterval(ttl))
    return value
  }

  func observe(
    _ key: String, api: AccountControls, kind: LiveAvatarKind, id: String, accountID: String,
    receive: (NSImage?) -> Void
  ) async {
    var delay: UInt64 = 2
    while !Task.isCancelled {
      let result = await image(key, api: api, kind: kind, id: id, accountID: accountID)
      guard !Task.isCancelled else { return }
      receive(result.image)
      guard result.retry else { return }
      do { try await Task.sleep(nanoseconds: delay * 1_000_000_000) } catch { return }
      delay = min(delay * 2, 60)
    }
  }

  private func leave(_ key: String, generation: UUID, observer: UUID) {
    guard var pending = loading[key], pending.generation == generation else { return }
    pending.observers.remove(observer)
    if pending.observers.isEmpty {
      pending.task.cancel()
      loading[key] = nil
    } else {
      loading[key] = pending
    }
  }
}

struct LiveAvatar: View {
  let api: AccountControls
  let kind: LiveAvatarKind
  let id: String
  let label: String
  let size: CGFloat
  let accountID: String?

  @State private var loaded: (String, NSImage)?
  private var key: String {
    [accountID ?? "", kind.rawValue, kind == .me ? accountID ?? "" : id]
      .joined(separator: "/")
  }
  var body: some View {
    Group {
      if let loaded, loaded.0 == key {
        Image(nsImage: loaded.1).resizable().interpolation(.high).scaledToFill()
      } else {
        Avatar(key: nil, label: label, size: size)
      }
    }
    .frame(width: size, height: size).clipShape(Circle())
    .accessibilityHidden(true)
    .task(id: key) {
      let current = key
      guard let accountID, !accountID.isEmpty, kind == .me || !id.isEmpty else {
        loaded = nil
        return
      }
      await LiveAvatarCache.shared.observe(
        current, api: api, kind: kind, id: id, accountID: accountID
      ) { image in
        loaded = image.map { (current, $0) }
      }
    }
  }
}
