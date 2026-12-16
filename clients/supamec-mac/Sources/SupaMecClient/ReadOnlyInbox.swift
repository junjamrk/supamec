import Foundation
import Combine
import SupaMecAPI

public enum ReadOnlyLaunchMode: Equatable {
  case fixture, checkFixture, core(URL)

  public init?(arguments: [String], coreURL: String? = nil, desktopBundle: Bool = false) {
    if arguments.isEmpty, desktopBundle || coreURL != nil {
      guard let coreURL, let origin = URL(string: coreURL).flatMap(CoreClient.loopbackOrigin) else { return nil }
      self = .core(origin)
      return
    }
    switch arguments {
    case [], ["--fixture"]: self = .fixture
    case ["--check-fixture"]: self = .checkFixture
    default:
      guard arguments.count == 2, arguments[0] == "--core", let input = URL(string: arguments[1]),
            let origin = CoreClient.loopbackOrigin(input) else { return nil }
      self = .core(origin)
    }
  }
}

private struct Fixture: Decodable {
  let chats: [Chat]
  let messages: [Message]
}

@MainActor
public final class ReadOnlyInbox: ObservableObject {
  let rooms: [Chat]
  private let messages: [String: [Message]]
  @Published private(set) var selected: String?

  public init() throws {
    guard let url = SupaMecClientResources.bundle.url(forResource: "fixture", withExtension: "json")
    else { throw CocoaError(.fileNoSuchFile) }
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    rooms = fixture.chats
    messages = Dictionary(grouping: fixture.messages, by: \.chatId)
      .mapValues { Message.merge([], $0) }
    selected = rooms.first?.id
  }

  var room: Chat? { rooms.first { $0.id == selected } }
  var timeline: [Message] { selected.flatMap { messages[$0] } ?? [] }
  func choose(_ chat: Chat) { selected = chat.id }
  public var summary: String {
    "\(rooms.count) fixture conversations, \(messages.values.reduce(0) { $0 + $1.count }) messages"
  }
}
