import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

extension PresenceAndVoiceStore {
  @discardableResult
  public func handleWindowCaptureRequest(payload: [String: Any]) async -> Bool {
    let requestId = ((payload["requestId"] as? String) ?? (payload["request_id"] as? String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !requestId.isEmpty else { return false }
    let appName = (payload["appName"] as? String) ?? (payload["app_name"] as? String)
    let bundleId = (payload["bundleId"] as? String) ?? (payload["bundle_id"] as? String)
    let windowTitle = (payload["windowTitle"] as? String) ?? (payload["window_title"] as? String)

    let result: WindowCapturePayload
    do {
      try voiceCaptureConsentPolicy.validateScreenCapture()
      if let provider = windowCaptureProvider {
        result = await provider(requestId, appName, bundleId, windowTitle)
      } else {
        result = await Self.performOnDemandWindowCapture(
          requestId: requestId,
          appName: appName,
          bundleId: bundleId,
          windowTitle: windowTitle,
          consentPolicy: voiceCaptureConsentPolicy
        )
      }
    } catch {
      onAudit?("已拒绝未授权按需窗口捕获请求 (\(requestId)): screen_capture_opt_in_required")
      result = WindowCapturePayload(
        requestId: requestId,
        ok: false,
        appName: appName,
        error: "screen_capture_opt_in_required"
      )
    }
    guard transport.isCoreAPIConfigured else { return false }
    var body: [String: Any] = ["requestId": result.requestId, "ok": result.ok]
    if let v = result.appName { body["appName"] = v }
    if let v = result.windowTitle { body["windowTitle"] = v }
    if let v = result.repoPath { body["repoPath"] = v }
    if let v = result.gitBranch { body["gitBranch"] = v }
    if let v = result.ocrTextSnippet { body["ocrTextSnippet"] = v }
    if let v = result.imageBase64 { body["imageBase64"] = v }
    if let v = result.error { body["error"] = v }
    do {
      _ = try await transport.performCoreRequest(method: "POST", segments: ["api", "presence", "window-capture"], jsonBody: body)
      onAudit?("已响应按需窗口捕获请求 (\(requestId), ok=\(result.ok))")
      return result.ok
    } catch {
      onAudit?("回传按需窗口捕获失败 (\(requestId))：\(error.localizedDescription)")
      return false
    }
  }

  public static func performOnDemandWindowCapture(
    requestId: String,
    appName: String?,
    bundleId: String?,
    windowTitle: String?,
    consentPolicy: VoiceCaptureConsentPolicy = .strictDefault
  ) async -> WindowCapturePayload {
    do {
      try consentPolicy.validateScreenCapture()
    } catch {
      return WindowCapturePayload(
        requestId: requestId,
        ok: false,
        appName: appName,
        error: "screen_capture_opt_in_required"
      )
    }

    let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
    let requestedApp = appName?.trimmingCharacters(in: .whitespacesAndNewlines)
    let targetAppLabel = (requestedApp?.isEmpty == false) ? requestedApp! : frontApp
    if StateProbe.workspaceBlocklistedApps.contains(where: { blocked in
      targetAppLabel.localizedCaseInsensitiveCompare(blocked) == .orderedSame
        || frontApp.localizedCaseInsensitiveCompare(blocked) == .orderedSame
        || (bundleId?.localizedCaseInsensitiveContains(blocked) == true)
    }) {
      return WindowCapturePayload(
        requestId: requestId,
        ok: false,
        appName: targetAppLabel.isEmpty ? nil : targetAppLabel,
        error: "blocked_sensitive_window"
      )
    }
    guard CGPreflightScreenCaptureAccess() else {
      return WindowCapturePayload(
        requestId: requestId,
        ok: false,
        appName: targetAppLabel.isEmpty ? nil : targetAppLabel,
        error: "screen_recording_permission_denied"
      )
    }
    var resolvedApp = targetAppLabel
    let ctx = StateProbe.defaultWorkspaceContext(forFrontApp: resolvedApp)
    var imageBase64: String? = nil
    var resolvedTitle = ctx?.sanitizedWindowTitle
    if #available(macOS 14.0, *) {
      if let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) {
        let onScreen = content.windows.filter { $0.windowLayer == 0 }
        let target: SCWindow? = {
          if let windowTitle, !windowTitle.isEmpty {
            if let requestedApp, !requestedApp.isEmpty,
               let exactBoth = onScreen.first(where: {
                 $0.title?.localizedCaseInsensitiveContains(windowTitle) == true
                   && $0.owningApplication?.applicationName.localizedCaseInsensitiveCompare(requestedApp) == .orderedSame
               }) {
              return exactBoth
            }
            if let byTitle = onScreen.first(where: { $0.title?.localizedCaseInsensitiveContains(windowTitle) == true }) {
              return byTitle
            }
          }
          if let bundleId, !bundleId.isEmpty,
             let byBundle = onScreen.first(where: { $0.owningApplication?.bundleIdentifier == bundleId }) {
            return byBundle
          }
          if let requestedApp, !requestedApp.isEmpty,
             let byApp = onScreen.first(where: {
               $0.owningApplication?.applicationName.localizedCaseInsensitiveCompare(requestedApp) == .orderedSame
             }) {
            return byApp
          }
          return onScreen.first(where: { $0.owningApplication?.applicationName == frontApp })
        }()
        if let target {
          if let ownerName = target.owningApplication?.applicationName, !ownerName.isEmpty {
            resolvedApp = ownerName
          }
          if resolvedTitle == nil, let t = target.title {
            resolvedTitle = StateProbe.sanitizeWindowTitle(t)
          }
          let filter = SCContentFilter(desktopIndependentWindow: target)
          let cfg = SCStreamConfiguration()
          cfg.width = min(1280, max(320, Int(target.frame.width)))
          cfg.height = min(800, max(200, Int(target.frame.height)))
          if let cgImg = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
            let rep = NSBitmapImageRep(cgImage: cgImg)
            if let png = rep.representation(using: .png, properties: [:]) {
              imageBase64 = png.base64EncodedString()
            }
          }
        }
      }
    }
    return WindowCapturePayload(
      requestId: requestId,
      ok: true,
      appName: resolvedApp.isEmpty ? nil : resolvedApp,
      windowTitle: resolvedTitle,
      repoPath: ctx?.activeRepoPath,
      gitBranch: ctx?.gitBranch,
      imageBase64: imageBase64
    )
  }
}
