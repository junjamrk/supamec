import Foundation
import SupaMecAPI

enum LedgerChoice: Equatable {
  case hour, tomorrow, evening, completion, resume, undo
  case reply(String)
  case undoProgress(event: String)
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
    case .evening:
      guard let today=calendar.date(bySettingHour:18,minute:30,second:0,of:now) else { throw CoreError.badResponse }
      let end=today > now ? today : calendar.date(byAdding:.day,value:1,to:today) ?? today
      body["action"]="snooze"; body["until"]=["time":ISO8601DateFormatter().string(from:end)]
    case .reply(let token):
      body["action"]="snooze"; body["until"]=["condition":"reply","token":token]
    case .completion:
      body["action"]="snooze"; body["until"]=["condition":"system_complete"]
    case .reserve(let title, let start, let minutes):
      body = ["baseVersion":version, "title":title, "startIso":start, "durationMinutes":minutes, "confirm":true]
    case .resume: body["action"]="resume"
    case .undo: body["action"]="undo"
    case .undoProgress(let event): body["action"]="undo_progress"; body["event"]=event
    }
    return try JSONSerialization.data(withJSONObject:body)
  }
}
