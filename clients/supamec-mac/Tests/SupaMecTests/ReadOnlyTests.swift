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

@Test func packagedDesktopOpensTheCoreWorkspaceFromTheLaunchEnvironment() throws {
  let legacy = DesktopMigration.launchEnvironment(in: [
    "AIU_CORE_URL": "http://localhost:12891", "AIU_CORE_TOKEN": "legacy-fixture-token",
  ])
  let canonical = DesktopMigration.launchEnvironment(in: [
    "MEC_CORE_URL": "http://localhost:12892", "MEC_CORE_TOKEN": "canonical-fixture-token",
    "AIU_CORE_URL": "http://localhost:12891", "AIU_CORE_TOKEN": "legacy-fixture-token",
  ])
  #expect(legacy.token == "legacy-fixture-token")
  #expect(canonical.token == "canonical-fixture-token")
  #expect(ReadOnlyLaunchMode(arguments: [], coreURL: legacy.url, desktopBundle: true)
    == .core(URL(string: "http://127.0.0.1:12891")!))
  #expect(ReadOnlyLaunchMode(arguments: [], coreURL: canonical.url, desktopBundle: true)
    == .core(URL(string: "http://127.0.0.1:12892")!))
  #expect(ReadOnlyLaunchMode(arguments: [], desktopBundle: true) == nil)
  #expect(ReadOnlyLaunchMode(arguments: [], coreURL: "https://example.com", desktopBundle: true) == nil)
  #expect(ReadOnlyLaunchMode(arguments: ["--fixture"], coreURL: canonical.url, desktopBundle: true) == .fixture)
  #expect(ReadOnlyLaunchMode(arguments: ["--check-fixture"], desktopBundle: true) == .checkFixture)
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
