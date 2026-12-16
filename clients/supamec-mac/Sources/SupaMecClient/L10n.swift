import Foundation

/// UI language resolution shared by the client views and the app shell.
/// The choice lives in `desktop.language` ("system" | "zh" | "en"); both the
/// settings picker and the desk language button write that key.
public enum L10n {
  public static let languageKey = "desktop.language"

  public static func isEnglish(language raw: String) -> Bool {
    let lang = raw == "system" ? (Locale.preferredLanguages.first ?? "en") : raw
    return !lang.lowercased().hasPrefix("zh")
  }

  public static var isEnglish: Bool {
    isEnglish(language: UserDefaults.standard.string(forKey: languageKey) ?? "system")
  }

  public static func text(_ zh: String, _ en: String) -> String {
    isEnglish ? en : zh
  }

  /// Display-only rewrite of copy persisted by older builds (assistant role,
  /// profile subtitles). Never applied to stored data.
  public static func normalizeLegacyChinese(_ raw: String) -> String {
    legacyPairs.reduce(raw) { out, pair in
      out.contains(pair.0) ? out.replacingOccurrences(of: pair.0, with: pair.1) : out
    }
  }

  private static let legacyPairs: [(String, String)] = [
    ("你的超级老兄 · 幕僚长与任务路由器", "你的 Mec"),
    ("幕僚长与任务路由器", "个人 AI 助手"),
    ("你的随身超级老兄", "你的随身 Mec"),
    ("你的超级老兄", "你的 Mec"),
    ("超级老兄", "Mec"),
    ("老兄", "Mec"),
    ("主动汇报、重点拍板与全局对话统管", "重点汇总、待办处理与随时对话"),
    ("主动汇报与全局统管", "重点汇总与随时对话"),
    ("幕僚台", "待办"),
    ("幕僚编排", "处理建议"),
    ("幕僚长", "Mec"),
    ("幕僚", "Mec"),
    ("每日早晚报 · 活刊", "每日简报 · 归档"),
    ("早晚报自动编排", "每日简报自动整理"),
    ("待我拍板", "待处理"),
    ("待拍板", "待处理"),
    ("拍板", "确认"),
  ]
}
