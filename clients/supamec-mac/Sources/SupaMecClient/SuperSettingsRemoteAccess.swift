import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI
import SupaMecAPI

/// Settings → 远程访问. Lets the web and mobile clients reach this Mac over the owner's own tailnet
/// (Tailscale Serve; never the public internet). Each device gets its own token, shown once.
struct SuperSettingsRemoteAccessTab: View {
  let connection: CoreConnection
  let reduceMotion: Bool
  @State private var status: RemoteAccessStatus?
  @State private var pairing: PairRemoteDeviceResponse?
  @State private var deviceName = ""
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    Group {
      tile {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("远程访问").font(Theme.font(13, .semibold))
            Text("让手机和网页端通过你自己的 Tailscale 网络访问这台 Mac；不会暴露到公网").font(Theme.font(11)).foregroundStyle(Theme.muted)
          }
          Spacer()
          SupaMecCapsuleToggle(
            isOn: Binding(get: { status?.enabled ?? false }, set: { next in Task { await setEnabled(next) } }),
            reduceMotion: reduceMotion
          )
          .disabled(busy || status == nil)
        }
        if let status { statusRows(status) }
      }
      if let pairing { pairingCard(pairing) }
      tile {
        Text("已配对设备").font(Theme.font(12.5, .semibold))
        HStack(spacing: 8) {
          TextField("设备名称，例如 我的 iPhone", text: $deviceName)
            .textFieldStyle(.roundedBorder).font(Theme.font(12))
          Button("配对新设备") { Task { await pair() } }
            .modifier(DeskPillStyle())
            .disabled(busy || deviceName.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        let devices = status?.devices ?? []
        if devices.isEmpty {
          CoreHintText(text: "还没有配对的设备。")
        }
        ForEach(devices, id: \.deviceId) { device in
          Divider()
          HStack(spacing: 8) {
            Image(systemName: "iphone").foregroundStyle(Theme.muted)
            VStack(alignment: .leading, spacing: 2) {
              Text(verbatim: device.name).font(Theme.font(12.5, .semibold))
              Text(verbatim: lastSeen(device)).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            }
            Spacer()
            Button("撤销") { Task { await revoke(device) } }
              .font(Theme.font(10.5, .semibold)).foregroundStyle(Color(rgb: 0xc9372c))
              .disabled(busy)
          }
        }
      }
      if let error {
        Text(verbatim: error).font(Theme.font(12)).foregroundStyle(Color(rgb: 0xc9372c)).textSelection(.enabled)
      }
      Text("配对设备可以查看待办、审批、追问 Agent 和一键急停；不能修改模型密钥、连接器、Vault、MCP、自主等级或远程访问本身。")
        .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
    }
    .task { await load() }
  }

  @ViewBuilder private func statusRows(_ status: RemoteAccessStatus) -> some View {
    Divider()
    row("Tailscale", value: tailscaleText(status.tailscale))
    if let url = status.url {
      Divider()
      HStack(spacing: 8) {
        Text("访问地址").font(Theme.font(12.5, .semibold))
        Spacer()
        Text(verbatim: url).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
          .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
        Button("复制") { copy(url) }.font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
      }
    }
    if let problem = status.error {
      Divider()
      HStack(alignment: .top, spacing: 8) {
        Text(verbatim: problem).font(Theme.font(11)).foregroundStyle(Color(rgb: 0xc9372c)).textSelection(.enabled)
        Spacer()
        if status.enabled {
          Button("重试") { Task { await setEnabled(true) } }
            .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent).disabled(busy)
        }
      }
    }
  }

  private func pairingCard(_ pairing: PairRemoteDeviceResponse) -> some View {
    tile {
      HStack {
        Text(verbatim: "「\(pairing.device.name)」的配对信息").font(Theme.font(12.5, .semibold))
        Spacer()
        Button("完成") { self.pairing = nil }.font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
      }
      Text("令牌只显示这一次，关闭后无法再查看。用手机相机扫码即可打开移动端，令牌会自动保存在手机上。").font(Theme.font(11)).foregroundStyle(Theme.muted)
      HStack(alignment: .top, spacing: 14) {
        if let link = pairingLink(pairing), let image = qrImage(link) {
          Image(nsImage: image).interpolation(.none).resizable().frame(width: 132, height: 132)
            .background(Color.white).clipShape(RoundedRectangle(cornerRadius: 8))
        }
        VStack(alignment: .leading, spacing: 8) {
          labeled("地址", pairing.url ?? "远程访问开启并连上 Tailscale 后显示")
          labeled("令牌", pairing.token)
          Button("复制令牌") { copy(pairing.token) }.modifier(DeskPillStyle())
        }
      }
    }
  }

  private func row(_ title: String, value: String) -> some View {
    HStack(spacing: 8) {
      Text(verbatim: title).font(Theme.font(12.5, .semibold))
      Spacer()
      Text(verbatim: value).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(2).multilineTextAlignment(.trailing)
    }
  }

  private func labeled(_ title: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: title).font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled).lineLimit(3)
    }
  }

  private func tile<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) { content() }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
  }

  private func tailscaleText(_ ts: TailscaleStatus) -> String {
    if !ts.installed { return "未安装（从 tailscale.com 下载并登录）" }
    if !ts.running { return "未登录或未连接" }
    if !ts.httpsEnabled { return "\(ts.dnsName ?? "已连接") · 需在管理后台开启 HTTPS 证书" }
    return "已连接 · \(ts.dnsName ?? "")"
  }

  private func lastSeen(_ device: RemoteDevice) -> String {
    let created = "配对于 \(coreRelativeTime(device.createdAt))"
    guard let seen = device.lastSeenAt else { return created + " · 尚未使用" }
    let who = device.lastSeenLogin.map { " · \($0)" } ?? ""
    return created + " · 最近使用 \(coreRelativeTime(seen))" + who
  }

  /// The mobile companion URL on the tailnet. The token rides in the fragment, which browsers never
  /// send to a server; the page stores it on first open and strips it from the address bar.
  private func pairingLink(_ pairing: PairRemoteDeviceResponse) -> String? {
    guard let base = pairing.url?.trimmingCharacters(in: CharacterSet(charactersIn: "/")), !base.isEmpty,
          let token = pairing.token.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) else { return nil }
    return "\(base)/mobile#token=\(token)"
  }

  private func qrImage(_ text: String) -> NSImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(text.utf8)
    filter.correctionLevel = "M"
    guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
          let cg = CIContext().createCGImage(output, from: output.extent) else { return nil }
    return NSImage(cgImage: cg, size: NSSize(width: output.extent.width, height: output.extent.height))
  }

  private func copy(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
  }

  @MainActor private func load() async {
    guard let client = connection.client else { error = "连接本机 Core 后可设置远程访问。"; return }
    do {
      status = try await client.send(CoreAPI.getRemoteAccess(), serverMessages: true)
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func setEnabled(_ enabled: Bool) async {
    guard let client = connection.client else { return }
    busy = true
    defer { busy = false }
    do {
      status = try await client.send(CoreAPI.setRemoteAccess(SetRemoteAccessBody(enabled: enabled)), timeout: 45, serverMessages: true)
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func pair() async {
    guard let client = connection.client else { return }
    busy = true
    defer { busy = false }
    do {
      pairing = try await client.send(CoreAPI.pairRemoteDevice(PairRemoteDeviceBody(name: deviceName.trimmingCharacters(in: .whitespaces))), serverMessages: true)
      deviceName = ""
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func revoke(_ device: RemoteDevice) async {
    guard let client = connection.client else { return }
    busy = true
    defer { busy = false }
    do {
      _ = try await client.send(CoreAPI.revokeRemoteDevice(deviceId: device.deviceId), serverMessages: true)
      if pairing?.device.deviceId == device.deviceId { pairing = nil }
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }
}
