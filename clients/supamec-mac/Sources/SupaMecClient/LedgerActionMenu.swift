import SwiftUI
import SupaMecAPI

enum LedgerChoice: Equatable {
  case hour, tomorrow, completion, resume, undo
  case reply(String)
  case reserve(title: String, start: String, minutes: Int)

  func payload(version:String, now:Date = Date(), calendar:Calendar = .autoupdatingCurrent) throws -> Data {
    var body:[String:Any]=["requestId":UUID().uuidString.lowercased(),"baseVersion":version]
    switch self {
    case .hour:
      body["action"]="snooze"; body["until"]=["afterSeconds":3600]
    case .tomorrow:
      guard let day=calendar.date(byAdding:.day,value:1,to:calendar.startOfDay(for:now)),
            let end=calendar.date(bySettingHour:9,minute:30,second:0,of:day,matchingPolicy:.nextTime,repeatedTimePolicy:.first,direction:.forward) else { throw CoreError.badResponse }
      body["action"]="snooze"; body["until"]=["time":ISO8601DateFormatter().string(from:end)]
    case .reply(let token):
      body["action"]="snooze"; body["until"]=["condition":"reply","token":token]
    case .completion:
      body["action"]="snooze"; body["until"]=["condition":"system_complete"]
    case .reserve(let title, let start, let minutes):
      body = ["baseVersion":version, "title":title, "startIso":start, "durationMinutes":minutes, "confirm":true]
    case .resume: body["action"]="resume"
    case .undo: body["action"]="undo"
    }
    return try JSONSerialization.data(withJSONObject:body)
  }
}

struct LedgerActionMenu: View {
  let item:LedgerItem
  let english, saving:Bool
  let select:(LedgerChoice)->Void
  @State private var canUndo=false
  @State private var calendarOpen=false
  @State private var minutes=30
  private func t(_ zh:String,_ en:String)->String { english ? en : zh }
  private func instant(_ raw:String?)->Date? {
    guard let raw else { return nil }
    let parser=ISO8601DateFormatter()
    parser.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
    return parser.date(from:raw)
  }
  private func replyTitle(_ target:LedgerItem.ReplyTarget)->String {
    let title=english ? "Wait for "+target.label+" to reply" : "等"+target.label+"回复"
    if item.offeredReplies.filter({$0.label==target.label}).count>1, let day=instant(target.sentAt) {
      let when=day.formatted(.dateTime.month().day().hour().minute().second())
      let excerpt=String((target.excerpt ?? "").prefix(24))
      return [title,when,excerpt,target.qualifier ?? ""].filter { !$0.isEmpty }.joined(separator:" · ")
    }
    return title
  }
  var body:some View {
    VStack(alignment:.leading,spacing:7) {
      if let account = item.calendarReservationAccount, let due = item.dueAt, let start = instant(due), item.state == "pending_me" {
        Button(t("登记到日历…","Add to calendar…")) { calendarOpen = true }
          .popover(isPresented: $calendarOpen) {
            VStack(alignment: .leading, spacing: 10) {
              Text(item.conclusion).font(.headline)
              Text(account + " · " + start.formatted(date: .abbreviated, time: .shortened))
              Stepper(t("时长","Duration") + " · \(minutes) min", value: $minutes, in: 5...240, step: 5)
              Button(t("登记并凭回执核销","Reserve and close on receipt")) {
                calendarOpen = false
                select(.reserve(title:item.conclusion,start:due,minutes:minutes))
              }
            }.padding()
          }
      }
      if item.state=="snoozed" {
        if let date=instant(item.until?.time) {
          Text(verbatim:t("推迟至 ","Snoozed until ")+date.formatted(.dateTime.month().day().hour().minute().locale(Locale(identifier:english ? "en" : "zh_CN"))))
        } else if item.until?.condition=="reply" {
          if let person=item.waitingFor, !person.isEmpty { Text(verbatim:english ? "Waiting for "+person+" to reply" : "等待"+person+"回复") }
          else { Text(t("等待指定回复","Waiting for the selected reply")) }
        }
        else { Text(item.systemOfRecord=="chat" ? t("等待会话中确认办结","Waiting for completion in chat") : t("等待系统办结","Waiting for source completion")) }
        HStack(spacing:12) {
          Button(t("恢复提醒","Resume reminders")) { select(.resume) }
          if canUndo { Button(t("撤销推迟","Undo snooze")) { select(.undo) } }
        }.foregroundStyle(Theme.agent)
      } else {
        Menu {
          Button(t("1 小时","1 hour")) { select(.hour) }
          Button(t("明早 9:30","Tomorrow at 9:30")) { select(.tomorrow) }
          ForEach(item.offeredReplies) { target in
            Button(replyTitle(target)) { select(.reply(target.token)) }
          }
          Button(item.systemOfRecord=="chat" ? t("等这件事办结","Until this request is complete") : t("等系统完成","Until the source closes")) { select(.completion) }
        } label: {
          HStack(spacing:5) {
            Image(systemName:"clock")
            Text(t("推迟提醒","Snooze reminder"))
          }.padding(.horizontal,10).frame(height:28).background(Color(rgb:0xf4f4f4),in:Capsule())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .accessibilityLabel(t("推迟提醒","Snooze reminder"))
      }
    }.font(Theme.font(12,.semibold)).foregroundStyle(Theme.muted).disabled(saving)
      .task(id:item.actionVersion) {
        canUndo=false
        guard let issued=instant(item.actionAsOf),let until=instant(item.undoUntil) else { return }
        let remaining=max(0,min(5,until.timeIntervalSince(issued)))
        guard remaining>0 else { return }
        canUndo=true
        do { try await Task.sleep(nanoseconds:UInt64(remaining*1_000_000_000)) } catch { return }
        canUndo=false
      }
  }
}
