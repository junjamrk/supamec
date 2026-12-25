import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

@MainActor @Test func ruleDraftBindsTheShownProofAndRetriesWithOneRequest() async throws {
  let port=21490
  let hit={ (id:String,title:String) -> [String:Any] in ["id":id,"title":title,"state":"pending_me"] }
  MockCore.install(port:port) { method,path,_,_ in
    let tries=MockCore.calls(port:port).filter { $0.path==path }.count
    switch path {
    case "/api/obligations/one/rule":
      return MockCore.json(200,["origin":"one","project":"sample","conditions":[
        ["leaf":["field":"recognizer","op":"eq","value":"chat"],"label":"来源是「会话」","selected":true],
        ["leaf":["field":"counterparty","op":"in","value":["u1"],"scope":"any"],"label":"对方是「小林」","selected":false]]])
    case "/api/rules/dry-run":
      let affected=tries==1 ? [hit("one","核对周报"),hit("two","看下发布单")] : tries==2 ? [hit("one","核对周报")] : [hit("one","核对周报"),hit("three","整理会议纪要")]
      return MockCore.json(200,["description":"规则","total":affected.count,"unknown":0,"expected":[],"affected":affected,
        "blocked":NSNull(),"sample":"small","proof":"proof-\(tries)"])
    case "/api/rules" where method=="POST":
      // Activation answers 503, 409 and finally 200.
      if tries==1 { return MockCore.json(503,[:] as [String:Any]) }
      if tries==2 { return MockCore.json(409,["error":"Dry run is stale"]) }
      return MockCore.json(200,["rule":["id":"rule_1","project":"sample","description":"规则","origin":"one","version":1,"status":"active",
        "activatedAt":1,"updatedAt":1,"effects":2],"ignored":["one","three"],"replayed":false])
    default: return MockCore.json(404,[:] as [String:Any])
    }
  }
  let draft=IgnoreRuleDraft(api:try SessionFixtures.context(port:port,using:MockCore.self).client,item:"one")
  await draft.load(english:false)
  let proposal=try #require(draft.proposal)
  #expect(draft.leaves.map(\.field)==["recognizer"])
  #expect(draft.dryRun?.affected.map(\.id)==["one","two"] && !draft.canActivate)
  let person=try #require(proposal.conditions.first { $0.leaf.field=="counterparty" })
  await draft.toggle(person,english:false)
  #expect(draft.dryRun?.affected.map(\.id)==["one"] && draft.confirmed.isEmpty && !draft.canActivate)
  draft.confirmed=["one"]
  #expect(draft.canActivate)
  // A lost answer is retried with the very same request, so Core can replay it.
  #expect(await draft.activate(english:false)==nil)
  #expect(draft.failure != nil && draft.dryRun?.proof=="proof-2")
  // A stale proof re-runs the dry run and clears every confirmation.
  #expect(await draft.activate(english:false)==nil)
  #expect(draft.dryRun?.proof=="proof-3" && draft.confirmed.isEmpty && !draft.canActivate)
  #expect(draft.failure=="事项已变化，请重新核对干跑结果。")
  draft.confirmed=["one","three"]
  let enabled=await draft.activate(english:false)
  #expect(enabled?.ignored==["one","three"])
  let fields=MockCore.calls(port:port).filter { $0.method=="POST" }.compactMap(\.bodyJSON)
  let activations=fields.filter { $0["requestId"] != nil }
  #expect(activations.count==3)
  let first=try #require(activations.first),retry=activations[1],last=activations[2]
  #expect(NSDictionary(dictionary:first).isEqual(to:retry))
  #expect(first["proof"] as? String=="proof-2" && first["acknowledged"] as? [String]==["one"])
  #expect(last["proof"] as? String=="proof-3" && last["acknowledged"] as? [String]==["one","three"])
  #expect(last["requestId"] as? String != first["requestId"] as? String)
  let narrowed=try #require(fields.filter { $0["requestId"]==nil }.dropFirst().first)
  #expect(((narrowed["predicate"] as? [String:Any])?["all"] as? [[String:Any]])?.map { $0["field"] as? String }==["recognizer","counterparty"])
}
