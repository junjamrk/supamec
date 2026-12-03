import Combine
import Foundation

public struct AccountRoom: Decodable, Equatable {
  public let id, name, kind: String
}
public struct AccountMessage: Decodable, Equatable {
  public let id, room, author, name, role, kind, displayTime: String
  public let own: Bool
  public let edited: Bool?
  public let text: String?
  public let position: Int?
}
private struct AccountPage<Item:Decodable>: Decodable {
  let enabled: Bool
  let account, session, room, next: String?
  let items: [Item]
  let withdrawn: [String]?
}

@MainActor public final class AccountChatFeed: ObservableObject {
  private let api: CoreReadClient
  @Published public private(set) var rooms: [AccountRoom] = []
  @Published public private(set) var messages: [AccountMessage] = []
  @Published public private(set) var directoryError: String?
  @Published public private(set) var historyError: String?
  @Published public private(set) var loadingRooms = false
  @Published public private(set) var loadingHistory = false
  @Published public private(set) var enabled = false
  public private(set) var account: String?
  private var session: String?
  public private(set) var selected: String?
  private var directoryTicket = UUID(), historyTicket = UUID()
  private var roomCursor: String?, historyCursor: String?
  private var roomPages = 0, messagePages = 0
  public var hasMoreRooms: Bool { roomCursor != nil }
  public var hasOlderMessages: Bool { historyCursor != nil }

  public init(client:CoreReadClient) { api=client }

  public func hideHistory() {
    historyTicket=UUID()
    selected=nil
    messages=[]
    messagePages=0
    historyCursor=nil
    historyError=nil
    loadingHistory=false
  }
  public func suspend() {
    directoryTicket=UUID()
    hideHistory()
    rooms=[]
    account=nil
    session=nil
    roomCursor=nil
    roomPages=0
    loadingRooms=false
  }
  private func validKey(_ value:String?) -> Bool {
    guard let value, value.utf8.count == 64 else { return false }
    return value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
  private func query(_ session:String?,_ cursor:String?) -> [URLQueryItem] {
    var result:[URLQueryItem]=[]
    if let session { result.append(.init(name:"session",value:session)) }
    if let cursor { result.append(.init(name:"cursor",value:cursor)) }
    return result
  }
  public func directory(more:Bool=false) async {
    guard !more || (!loadingRooms && roomCursor != nil) else { return }
    let ticket=UUID()
    directoryTicket=ticket
    loadingRooms=true
    defer { if directoryTicket==ticket { loadingRooms=false } }
    var cursor=more ? roomCursor : nil, grant=more ? session : nil, scope=more ? account : nil
    var fetched=more ? rooms : [], seen=Set(fetched.map(\.id)), seenCursors=Set<String>()
    if let cursor { seenCursors.insert(cursor) }
    var count=more ? roomPages : 0
    do {
      for _ in 0..<(more ? 1 : max(1,roomPages)) {
        let page:AccountPage<AccountRoom> = try await api.request(["api","account","chats"],query:query(grant,cursor))
        guard ticket==directoryTicket, !Task.isCancelled else { return }
        guard page.enabled else { suspend(); enabled=false; directoryError=nil; return }
        guard validKey(page.account),validKey(page.session),scope==nil || scope==page.account,
              grant==nil || grant==page.session,
              page.items.allSatisfy({$0.id.hasPrefix("oc_") && ["group","topic","p2p"].contains($0.kind)}) else {
          throw CoreReadError.badResponse
        }
        grant=page.session
        scope=page.account
        fetched += page.items.filter { seen.insert($0.id).inserted }
        cursor=page.next
        count+=1
        guard let cursor else { break }
        guard !cursor.isEmpty,seenCursors.insert(cursor).inserted else { throw CoreReadError.badResponse }
      }
      if session != grant || account != scope || (selected.map { !seen.contains($0) } ?? false) { hideHistory() }
      account=scope
      session=grant
      roomPages=count
      roomCursor=cursor
      enabled=true
      directoryError=nil
      rooms=fetched
    } catch {
      guard ticket==directoryTicket, !Task.isCancelled else { return }
      if more && error as? CoreReadError == .chatPageExpired {
        roomPages+=1
        await directory()
        return
      }
      suspend()
      // Earlier Core releases omit this optional source.
      if error as? CoreReadError == .missing { enabled=false; directoryError=nil }
      else { directoryError=error.localizedDescription }
    }
  }
  public func history(_ room:String,older:Bool=false) async {
    guard let account,let session,rooms.contains(where:{$0.id==room}) else { return }
    guard !older || (selected==room && !loadingHistory && historyCursor != nil) else { return }
    if selected != room { hideHistory(); selected=room }
    let ticket=UUID()
    historyTicket=ticket
    loadingHistory=true
    defer { if historyTicket==ticket { loadingHistory=false } }
    var fetched=older ? Array(messages.reversed()) : []
    var cursor=older ? historyCursor : nil, count=older ? messagePages : 0
    var indices=Dictionary(uniqueKeysWithValues:fetched.enumerated().map { ($0.element.id,$0.offset) })
    var withdrawn=Set<String>(), seenCursors=Set<String>()
    if let cursor { seenCursors.insert(cursor) }
    do {
      for _ in 0..<(older ? 1 : max(1,messagePages)) {
        let page:AccountPage<AccountMessage> = try await api.request(["api","account","chats",room,"messages"],query:query(session,cursor))
        guard ticket==historyTicket, !Task.isCancelled else { return }
        guard page.enabled,page.account==account,page.session==session,page.room==room,
              page.items.allSatisfy({$0.room==room && $0.id.hasPrefix("om_")}) else { throw CoreReadError.identityChanged }
        withdrawn.formUnion(page.withdrawn ?? [])
        for item in page.items {
          if let i=indices[item.id] {
            if fetched[i].edited != true || item.edited == true { fetched[i]=item }
          } else {
            indices[item.id]=fetched.count
            fetched.append(item)
          }
        }
        cursor=page.next
        count+=1
        guard let cursor else { break }
        guard !cursor.isEmpty,seenCursors.insert(cursor).inserted else { throw CoreReadError.badResponse }
      }
      historyCursor=cursor
      messagePages=count
      historyError=nil
      messages=fetched.reversed().filter { !withdrawn.contains($0.id) }
    } catch {
      guard ticket==historyTicket,!Task.isCancelled else { return }
      if older && error as? CoreReadError == .chatPageExpired {
        messagePages+=1
        await history(room)
        return
      }
      let retryDepth=older ? messagePages+1 : max(1,messagePages)
      hideHistory()
      if let reason=error as? CoreReadError {
        switch reason {
        case .forbidden,.identityChanged,.chatAccess:
          suspend(); directoryError=error.localizedDescription; return
        case .missing:
          rooms.removeAll { $0.id==room }; directoryError=error.localizedDescription; return
        default: break
        }
      }
      selected=room
      // Retry revalidates every previously visible page, including the older page that failed.
      messagePages=retryDepth
      historyError=error.localizedDescription
    }
  }
}
