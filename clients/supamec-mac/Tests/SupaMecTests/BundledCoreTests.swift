import Foundation
import Testing
@testable import SupaMecClient

@Suite struct BundledCoreTests {
  @Test func readsOnlyTheLoopbackListeningLine() {
    let line = #"{"status":"listening","url":"http://127.0.0.1:8766","observeOnly":true}"#
    #expect(BundledCore.listeningURL(inLine: line)?.absoluteString == "http://127.0.0.1:8766")
    #expect(BundledCore.listeningURL(inLine: #"{"status":"stopping"}"#) == nil)
    #expect(BundledCore.listeningURL(inLine: #"{"status":"listening","url":"http://example.com:8766"}"#) == nil)
    #expect(BundledCore.listeningURL(inLine: "not json") == nil)
  }

  @Test func keepsOutboundWritesOffUnlessAskedAndSharesTheCliStateDirectory() {
    let entry = URL(fileURLWithPath: "/app/core/main.ts")
    let state = URL(fileURLWithPath: "/home/.mec")
    #expect(BundledCore.arguments(entry: entry, stateDir: state, port: 8766, live: false)
      == ["/app/core/main.ts", "--port", "8766", "--state-dir", "/home/.mec", "--observe-only"])
    #expect(BundledCore.arguments(entry: entry, stateDir: state, port: 0, live: true).last == "--live")
    let home = URL(fileURLWithPath: "/Users/someone")
    #expect(BundledCore.stateDirectory(environment: [:], home: home).path == "/Users/someone/.mec")
    #expect(BundledCore.stateDirectory(environment: ["MEC_STATE_DIR": "/tmp/mec"], home: home).path == "/tmp/mec")
  }

  @Test func dropsLauncherCredentialsFromTheCoreEnvironment() {
    let env = BundledCore.coreEnvironment(nodeDir: URL(fileURLWithPath: "/app/bin"),
                                          base: ["MEC_CORE_TOKEN": "t", "MEC_CORE_URL": "u", "HOME": "/h", "PATH": "/usr/bin"])
    #expect(env["MEC_CORE_TOKEN"] == nil && env["MEC_CORE_URL"] == nil)
    #expect(env["HOME"] == "/h")
    #expect(env["PATH"]?.hasPrefix("/app/bin:") == true)
  }
}
