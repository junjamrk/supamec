import Foundation

/// Core's refusal to install a package from another publisher than the app the owner has.
public struct CorePublisherChange: Decodable, Equatable, Sendable {
  public let error: String
  /// Nil when the owner made the app. A package can never replace it.
  public let knownKeyId: String?
  public let publisherKeyId: String
}

public enum CoreError: LocalizedError, Equatable, Sendable {
  case invalidOrigin, missingToken, forbidden, missing, identityChanged, unavailable, badResponse
  case badStatus(Int)
  case chatAccess(String?)
  case chatPageExpired
  /// A refusal with Core's own explanation. Thrown only to callers that pass `serverMessages: true`.
  case server(status: Int, message: String, code: String?)
  case publisherChanged(CorePublisherChange)

  public var temporary: Bool {
    switch self {
    case .unavailable: return true
    case .badStatus(let status), .server(let status, _, _): return status >= 500
    default: return false
    }
  }

  public var errorDescription: String? {
    switch self {
    case .invalidOrigin: return "Core 地址必须是本机回环地址。"
    case .missingToken: return "启动器需要提供 MEC_CORE_TOKEN。"
    case .forbidden: return "Core 未授权此访问。请核对启动器提供的令牌。"
    case .identityChanged: return "Core 身份已变化，请刷新个人提醒。"
    case .chatAccess(let scope): return scope.map { "当前通道缺少读取权限 " + $0 } ?? "当前账号身份无法读取此会话，请核对账号与权限。"
    case .chatPageExpired: return "会话翻页位置已失效，请刷新会话。"
    case .missing: return "这条记录当前不可见。"
    case .unavailable: return "无法连接本机 Core。"
    case .badResponse: return "Core 响应与当前客户端的读取协议不符。"
    case .badStatus(409): return "知识版本已经变化，请查看当前版本再编辑。"
    case .badStatus(let status): return "Core 返回 HTTP " + String(status) + "。"
    case .server(_, let message, _): return message
    case .publisherChanged(let change): return change.error
    }
  }
}
