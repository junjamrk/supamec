import Testing
import SwiftUI
@testable import SupaMecClient

@Test func launchModesAreExplicit() {
  #expect(ReadOnlyLaunchMode(arguments: []) == .fixture)
  #expect(ReadOnlyLaunchMode(arguments: ["--fixture"]) == .fixture)
  #expect(ReadOnlyLaunchMode(arguments: ["--check-fixture"]) == .checkFixture)
  for args in [["--live"], ["--send"], ["--fixture", "another.json"]] {
    #expect(ReadOnlyLaunchMode(arguments: args) == nil)
  }
}

@MainActor @Test func conversationSelectionAndOriginalMessageMerge() throws {
  let inbox = try ReadOnlyInbox()
  #expect(inbox.room?.id == "sim-alpha")
  #expect(inbox.timeline.map(\.id) == ["sim-a1", "sim-a2"])
  let original = try #require(inbox.timeline.last)
  var echo = original
  echo.name = ""
  echo.replyExcerpt = nil
  let merged = Message.merge([original], [echo])
  try #require(merged.count == 1)
  #expect(merged[0].title == original.title)
  #expect(merged[0].replyExcerpt == original.replyExcerpt)
  inbox.choose(try #require(inbox.rooms.last))
  #expect(inbox.timeline.map(\.id) == ["sim-b1"])
  #expect(inbox.summary == "2 fixture conversations, 3 messages")
}

@MainActor @Test func nativeConversationRendersOffscreen() throws {
  let inbox = try ReadOnlyInbox()
  let renderer = ImageRenderer(content: ChatView(inbox: inbox).frame(width: 960, height: 600))
  renderer.scale = 1
  let image = try #require(renderer.cgImage)
  #expect(image.width == 960)
  #expect(image.height == 600)
}
