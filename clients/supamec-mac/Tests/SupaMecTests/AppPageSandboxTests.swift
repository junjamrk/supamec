import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

@MainActor
@Test func anAppPageCannotReachTheNetworkAndAnOversizedPageIsRefused() throws {
  let digest = String(repeating: "e", count: 64)
  // 1) 2.5 MiB rendered HTML succeeds under 4 MiB cap; > 4 MiB is rejected
  let mediumHtml = "<!doctype html><html><body>" + String(repeating: "A", count: 2_500_000) + "</body></html>"
  let payloadData = try JSONSerialization.data(withJSONObject: [
    "protocol": "supamec.app.v2",
    "appId": "stock-desk",
    "resource": "ui://stock-desk",
    "html": mediumHtml,
    "digest": digest,
    "revision": 2,
    "actions": [],
  ])
  let parsed = try NativeSurfacePayload.parse(
    from: payloadData, expectedSurface: "ui://stock-desk", expectedAppId: "stock-desk", forceV2: true
  )
  #expect(parsed.html.utf8.count > 2 * 1024 * 1024)

  let oversizedHtml = String(repeating: "B", count: 4 * 1024 * 1024 + 16)
  let oversizedData = try JSONSerialization.data(withJSONObject: [
    "protocol": "supamec.app.v2",
    "appId": "stock-desk",
    "resource": "ui://stock-desk",
    "html": oversizedHtml,
    "digest": digest,
    "actions": [],
  ])
  #expect(throws: CoreError.badResponse) {
    _ = try NativeSurfacePayload.parse(
      from: oversizedData, expectedSurface: "ui://stock-desk", expectedAppId: "stock-desk", forceV2: true
    )
  }

  // 2) Parent WKWebView container CSP permits `data:` in `script-src` for Core base64 ESM import maps
  let appSession = try CoreJSON.decode(SessionRecord.self, from: Data("""
  {
    "id": "v2app:stock-desk", "owner": "fixture", "scenario": "stock-desk", "kind": "app", "title": "Stock Desk",
    "surface": "ui://stock-desk", "attention": "quiet", "attentionCount": 0, "muted": false, "pinned": false,
    "updatedAt": 1, "avatar": {"kind": "monogram", "text": "S", "color": "#264673"}, "packId": "stock-desk"
  }
  """.utf8))
  let sandbox = NativeSandbox(
    surface: parsed, session: appSession, activeTabId: nil, dark: false, dataPushEvent: nil,
    ready: {}, failed: {}, onSelectTab: { _ in }, onRequestEdit: { _ in },
    onRpc: { _, _ in .null }, submit: { _ in [:] }
  )
  let containerHTML = try sandbox.container()
  #expect(containerHTML.contains("script-src 'unsafe-inline' data:;"))
  #expect(containerHTML.contains("connect-src 'none'"))
}
