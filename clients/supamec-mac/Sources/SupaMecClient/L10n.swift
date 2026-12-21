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
}
