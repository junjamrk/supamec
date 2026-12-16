import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Settings › Appearance: pick a built-in VS Code–style theme or import a theme JSON.
struct WorkbenchThemePicker: View {
  @ObservedObject var store: WorkbenchThemeStore
  @State private var importError: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text(L10n.text("颜色主题（VS Code Color Theme）", "Color Theme (VS Code)")).font(Theme.font(13, .semibold))
          Text(verbatim: L10n.text("当前生效：", "Active: ") + store.active.name)
            .font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
        Spacer()
        Button(L10n.text("导入 JSON…", "Import JSON…"), action: importTheme)
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.agent)
          .padding(.horizontal, 10).frame(height: 25)
          .background(Theme.purple, in: Capsule())
      }
      if let importError {
        Text(verbatim: importError).font(Theme.font(11)).foregroundStyle(Color(rgb: 0xc0352b))
      }
      Toggle(isOn: $store.autoDetectColorScheme) {
        VStack(alignment: .leading, spacing: 2) {
          Text(L10n.text("跟随系统明暗自动切换", "Follow system light/dark")).font(Theme.font(12.5, .semibold))
          Text(verbatim: "window.autoDetectColorScheme").font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
      }
      .toggleStyle(.switch).tint(Theme.agent)

      LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
        ForEach(store.allThemes) { preset in
          swatch(preset, selected: store.active.id == preset.id)
        }
      }
    }
  }

  private func swatch(_ preset: WorkbenchThemePreset, selected: Bool) -> some View {
    Button { store.select(preset.id) } label: {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 0) {
          preset.railGradient.frame(width: 14)
          preset.sidebarGradient.frame(width: 44)
          ZStack(alignment: .bottomTrailing) {
            Color(rgb: preset.bgHex)
            Capsule().fill(Color(rgb: preset.agentHex)).frame(width: 22, height: 7).padding(6)
          }
        }
        .frame(height: 36)
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color.black.opacity(0.12), lineWidth: 1))
        HStack(spacing: 4) {
          Text(verbatim: preset.name).font(Theme.font(11.5, .semibold)).lineLimit(1)
          Spacer(minLength: 2)
          Text(selected ? L10n.text("生效中", "Active") : (preset.isDark ? L10n.text("深色", "Dark") : L10n.text("浅色", "Light")))
            .font(Theme.font(9.5, .bold))
            .foregroundStyle(selected ? Theme.agent : Theme.muted)
        }
      }
      .padding(8)
      .background(Color(rgb: preset.surfaceHex).opacity(0.16), in: RoundedRectangle(cornerRadius: 11))
      .overlay(
        RoundedRectangle(cornerRadius: 11)
          .stroke(selected ? Theme.agent : Theme.line, lineWidth: selected ? 1.5 : 1)
      )
    }
    .buttonStyle(.plain)
  }

  private func importTheme() {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.allowedContentTypes = [.json]
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      let data = try Data(contentsOf: url)
      try store.importVSCodeJson(data, fallbackName: url.deletingPathExtension().lastPathComponent)
      importError = nil
    } catch {
      importError = L10n.text("导入失败：", "Import failed: ") + error.localizedDescription
    }
  }
}
