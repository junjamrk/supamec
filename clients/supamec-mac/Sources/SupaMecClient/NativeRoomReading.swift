import SwiftUI
import SupaMecAPI

struct NativeRoomReading: Identifiable {
  let identity: NativeRoomIdentity
  let title: String
  let state: PinReadingDepthResponse
  var id: String { identity.id }

  var label: String {
    sessionText(state.pinned ? "intake_pinned" : "intake_auto",
                ["level": sessionText("intake_level_" + state.level.rawValue)])
  }

  @MainActor
  static func load(_ room: NativeRoomModel, session: SessionRecord) async -> Self? {
    guard [.group, .person, .connection].contains(session.kind), !session.id.isEmpty,
          room.current, room.identity == NativeRoomIdentity(room.context, session) else { return nil }
    let identity = room.identity
    do {
      try identity.connection.check(room.context, destination: .session(identity.id), writing: false)
      let result = try await room.context.client.send(CoreAPI.getReadingDepth())
      try room.checkCurrent()
      try identity.connection.check(room.context, destination: .session(identity.id), writing: false)
      guard let state = result.items.first(where: { $0.session == identity.id }),
            state.level.undocumentedValue == nil, state.reason.undocumentedValue == nil else { return nil }
      return Self(identity: identity, title: session.title, state: state)
    } catch {
      // Reading is optional. A missing response must not disable the rest of the conversation.
      return nil
    }
  }

  @MainActor
  func check(_ context: SessionContext) throws {
    try identity.connection.check(context, destination: .session(id), writing: true)
    guard !context.desk.privacyMasked, context.navigation.sheet == nil,
          let current = context.navigation.current, NativeRoomIdentity(context, current) == identity,
          state.session == id else { throw CoreError.identityChanged }
  }
}

@MainActor
struct NativeRoomReadingSheet: View {
  private typealias Level = PinReadingDepthBody.Level
  let context: SessionContext
  let reading: NativeRoomReading
  let finish: (NativeRoomReading?) -> Void
  @State private var selected: Level?
  @State private var saving: Task<Void, Never>?
  @State private var failed = false

  init(context: SessionContext, reading: NativeRoomReading, finish: @escaping (NativeRoomReading?) -> Void) {
    self.context = context
    self.reading = reading
    self.finish = finish
    _selected = State(initialValue: reading.state.pinned ? Level(rawValue: reading.state.level.rawValue) : nil)
  }

  var body: some View {
    let state = reading.state
    let interval = state.level == .digest || state.level == .deep
      ? " · " + nativeIntakeInterval(Double(state.intervalMs)) : ""
    NativeMarketSheet(title: sessionText("intake_depth"), busy: saving != nil, close: { finish(nil) }) {
      VStack(alignment: .leading, spacing: 6) {
        Text(verbatim: reading.title).font(.headline)
        Text(verbatim: sessionText("intake_reason_" + state.reason.rawValue) + interval)
          .accessibilityIdentifier("room.reading.reason")
        if state.windows > 0 {
          Text(sessionText("intake_yield", ["n": String(state.windows), "useful": String(state.productive)]))
            .font(.caption).foregroundStyle(.secondary)
            .accessibilityIdentifier("room.reading.yield")
        }
      }
      Picker(sessionText("intake_choice"), selection: $selected) {
        Text(sessionText("intake_automatic")).tag(Level?.none)
          .accessibilityIdentifier("room.reading.level.auto")
        ForEach([Level.rules, .judge, .digest, .deep], id: \.self) { option in
          Text(sessionText("intake_level_" + option.rawValue)).tag(Optional(option))
            .accessibilityIdentifier("room.reading.level." + option.rawValue)
        }
      }
      .accessibilityIdentifier("room.reading.choice")
      Text(sessionText("intake_pin_hint")).font(.caption).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } footer: {
      if failed { NativeMarketFailure(message: sessionText("session_unsaved")) }
      Button(sessionText("settings_save"), action: save)
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("room.reading.save")
    }
    .onDisappear { saving?.cancel() }
  }

  private func save() {
    guard saving == nil else { return }
    failed = false
    let body = PinReadingDepthBody(session: reading.id, level: selected)
    saving = Task { @MainActor in
      defer { if !Task.isCancelled { saving = nil } }
      do {
        try reading.check(context)
        let result = try await context.client.send(CoreAPI.pinReadingDepth(body))
        try reading.check(context)
        guard result.session == reading.id, result.level.undocumentedValue == nil, result.reason.undocumentedValue == nil,
              (result.pinned ? result.level.rawValue : nil) == body.level?.rawValue else { throw CoreError.badResponse }
        finish(NativeRoomReading(identity: reading.identity, title: reading.title, state: result))
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }
}
