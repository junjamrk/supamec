import AppKit
import Combine
import SupaMecClient

@MainActor extension Inbox {
  func isAccountRoom(_ key:String?) -> Bool { key?.hasPrefix("core.account/") == true }
  func accountRoomKey(_ raw:String) -> String? {
    accountFeed?.account.map { "core.account/" + $0 + "/" + raw }
  }
  var accountRooms:[Chat] {
    guard identity=="me",!contacts,let feed=accountFeed else { return [] }
    return feed.rooms.compactMap { room in
      guard let key=accountRoomKey(room.id) else { return nil }
      var chat=Chat(id:key,name:room.name.isEmpty ? room.id : room.name)
      if selected==key,feed.selected==room.id,let row=feed.messages.last {
        let last=accountMessage(row,key:key)
        chat.preview=last.preview
        chat.time=last.timeLabel
      }
      return chat
    }
  }
  var selectedAccountRoom:String? {
    guard !contacts,identity=="me",let selected,isAccountRoom(selected),
          let id=selected.split(separator:"/").last.map(String.init),accountRoomKey(id)==selected,
          accountFeed?.rooms.contains(where:{$0.id==id})==true else { return nil }
    return id
  }
  var accountTimeline:[Message] {
    guard let feed=accountFeed,let room=selectedAccountRoom,feed.selected==room,let key=selected else { return [] }
    return feed.messages.map { accountMessage($0,key:key) }
  }
  private func accountMessage(_ row: AccountMessage,key:String) -> Message {
    let prefs=DesktopPreferences.shared
    let body:String
    switch row.kind {
    case "text": body=row.text ?? ""
    case "image": body=prefs.text("[图片]","[Image]")
    case "post": body=prefs.text("[富文本消息]","[Rich text]")
    case "interactive": body=prefs.text("[卡片]","[Card]")
    case "file": body=prefs.text("[文件]","[File]")
    case "audio": body=prefs.text("[语音]","[Audio]")
    default: body=prefs.text("[飞书消息]","[Lark message]")
    }
    let role=row.role=="agent" ? "Agent" : row.role=="bot" ? prefs.text("机器人","Bot") : "Human"
    return Message(id:row.id,chatId:key,sender:row.author,name:row.name,own:row.own,
      text:body,type:"text",position:row.position ?? 0,time:nil,role:role,clock:row.displayTime)
  }
  func readSelectedAccountRoom(older:Bool=false) async {
    guard !remindersOpen,let room=selectedAccountRoom else { return }
    await accountFeed?.history(room,older:older)
    if let details,isAccountRoom(details.id),!accountRooms.contains(where:{$0.id==details.id}) { self.details=nil }
  }
}
