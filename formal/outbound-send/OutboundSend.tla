---------------------------- MODULE OutboundSend ----------------------------
(* Sending from the owner's own chat account: one conversation, a few drafts, and everything that can happen     *)
(* while a send is being checked, reviewed and handed to the source.                                             *)
(*                                                                                                               *)
(* One action is one stretch of Core code with no `await` in it, or one commit where a crash in between matters. *)
(* README.md beside this file maps every action to its file and function.                                        *)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Drafts,       \* draft slots, numbered; a reply in slot d answers incoming message d
  Attempts,     \* how many runs of the send flow can be in the air at once
  Kinds,        \* what the agent may write: subset of {"undo", "silent", "ask", "post"}
  Limit,        \* automatic sends in a row before the breaker locks the conversation
  Messages,     \* incoming messages that can arrive
  OwnerActs,    \* owner actions in one run
  Crashes,      \* crashes in one run
  CheckErrors,  \* checks that throw in one run
  Break         \* names of guards taken out, to show that a property can fail. {} is the real code

VARIABLES
  row,     \* row[d]: the stored draft
  att,     \* att[a]: one run of the send flow, in memory
  reading, \* reading[d]: the reader is writing the reply to message d; holds the conversation level it saw
  conv,    \* the conversation and the settings around it
  core,    \* "up" or "down"
  left     \* how many crashes, owner actions and errors may still happen

vars == <<row, att, reading, conv, core, left>>

(* Time is counted per draft in the four stretches the code tells apart.                                         *)
InWindow == 0   \* less than 60 seconds old: the owner can still undo
Elapsed  == 1   \* the undo window has passed
Overdue  == 2   \* more than 30 minutes old
MuchLater == 3  \* at least another 30 minutes after that

NoRow == [state |-> "none", level |-> "ask", post |-> FALSE, age |-> InWindow,
          levelMoved |-> FALSE, stopSeen |-> FALSE, rejected |-> FALSE, linked |-> TRUE,
          calls |-> 0, copies |-> 0, asked |-> TRUE, blind |-> FALSE, returned |-> FALSE, wrong |-> {}]
Idle == [at |-> "idle", d |-> 0, by |-> "clock", level |-> "ask", approved |-> FALSE, told |-> "none"]

Has(g) == g \notin Break

Automatic(l) == l \in {"undo", "silent"}
Pending(d) == row[d].state = "draft"
On(d) == {a \in Attempts : att[a].at # "idle" /\ att[a].d = d}
Free == {a \in Attempts : att[a].at = "idle"}
(* The claim consumes the automatic permit. Even a preflight refusal can return only an owner-reviewed draft.    *)
Settled(r, state) == [r EXCEPT !.state = state, !.age = Elapsed, !.levelMoved = FALSE, !.stopSeen = FALSE]
(* Code between two awaits: nothing else in Core runs until this attempt reaches its next await.                 *)
SameTick == \E a \in Attempts : att[a].at = "claimed"
Turn == core = "up" /\ ~SameTick

Init ==
  /\ row = [d \in Drafts |-> NoRow]
  /\ att = [a \in Attempts |-> Idle]
  /\ reading = [d \in Drafts |-> "no"]
  /\ conv = [level |-> "auto", stopped |-> FALSE, live |-> TRUE, newest |-> 1, count |-> 0, inARow |-> 0]
  /\ core = "up"
  /\ left = [owner |-> OwnerActs, crash |-> Crashes, error |-> CheckErrors]

-------------------------------------------------------------------------------
(* What the code asks before a send.                                                                             *)

Tripped == conv.count >= Limit

(* autoPolicyBlock: settings, the 30-minute limit, breaker. Stop makes it throw, which also ends the attempt.    *)
PolicyBlocks ==
  \/ conv.stopped
  \/ ~conv.live /\ Has("observe")
  \/ Tripped /\ Has("breaker")
AutoBlocks(d) == PolicyBlocks \/ (row[d].age >= Overdue /\ Has("overdue"))

(* sessionAllowed(..., 'auto'): level, mute, and that the conversation still ends where the draft was written.   *)
AutoPermit(d) ==
  /\ conv.level = "auto" \/ ~Has("level")
  /\ ~row[d].levelMoved \/ ~Has("autonomyAt")
  /\ conv.newest = d \/ ~Has("head")

(* sessionAllowed(..., 'approve'): a reply needs its link to the conversation, a scheduled post does not.        *)
OwnerPermit(d) ==
  row[d].post \/ (row[d].linked /\ (conv.newest = d \/ ~Has("head")))

(* What is wrong with calling the source for this draft now, judged from the facts and not from the guards.      *)
WrongNow(a, d) ==
  LET r == row[d]
      auto == att[a].by # "owner"
  IN  (IF r.state = "denied" THEN {"cancelled"} ELSE {})
      \cup (IF conv.stopped \/ (auto /\ r.stopSeen) THEN {"stopped"} ELSE {})
      \cup (IF auto /\ (conv.level # "auto" \/ r.levelMoved) THEN {"level"} ELSE {})
      \cup (IF ~conv.live THEN {"observe"} ELSE {})
      \cup (IF ~r.post /\ conv.newest # d THEN {"newer"} ELSE {})
      \cup (IF att[a].level = "undo" /\ r.age = InWindow THEN {"early"} ELSE {})
      \cup (IF auto /\ r.age >= Overdue THEN {"late"} ELSE {})
      \cup (IF auto /\ (~att[a].approved \/ r.rejected) THEN {"unreviewed"} ELSE {})

End(a) == att' = [att EXCEPT ![a] = Idle]
Goto(a, step) == att' = [att EXCEPT ![a].at = step]

(* autoRefusal / holdFailed -> downgradeToAsk: only a draft that is still automatic goes back to the owner.      *)
Asked(d) == IF Pending(d) /\ Automatic(row[d].level) THEN [row EXCEPT ![d].level = "ask", ![d].returned = TRUE] ELSE row
HandBack(a, d) == row' = Asked(d) /\ End(a)

-------------------------------------------------------------------------------
(* The conversation and the reader.                                                                              *)

MessageArrives ==
  /\ Turn /\ conv.newest < Messages
  /\ conv' = [conv EXCEPT !.newest = @ + 1]
  /\ UNCHANGED <<row, att, reading, core, left>>

(* handleInbound, up to its first await: older drafts are discarded, then the reply is prepared.                 *)
ReaderStarts(d) ==
  /\ Turn /\ d = conv.newest /\ row[d].state = "none" /\ reading[d] = "no"
  /\ row' = [o \in Drafts |-> IF Pending(o) /\ ~row[o].post THEN Settled(row[o], "denied") ELSE row[o]]
  /\ reading' = [reading EXCEPT ![d] = conv.level]
  /\ UNCHANGED <<att, conv, core, left>>

(* gate.executeAutoSend after checkDraft: save the row. A silent draft is sent on in the same call.              *)
ReaderSaves(d, kind) ==
  /\ Turn /\ reading[d] # "no" /\ kind \in Kinds \ {"post"}
  /\ ~conv.stopped
  /\ Automatic(kind) => reading[d] = "auto" /\ ~PolicyBlocks
  /\ reading' = [reading EXCEPT ![d] = "no"]
  /\ row' = [row EXCEPT ![d] = [NoRow EXCEPT !.state = "draft", !.level = kind]]
  /\ IF kind = "silent"
     THEN \E a \in Free : att' = [att EXCEPT ![a] = [Idle EXCEPT !.at = "checking", !.d = d, !.by = "reader", !.level = "silent"]]
     ELSE UNCHANGED att
  /\ UNCHANGED <<conv, core, left>>

(* A scheduled task leaves something for the owner to post. It answers no message and is never automatic.        *)
PostSaved(d) ==
  /\ Turn /\ "post" \in Kinds /\ row[d].state = "none" /\ reading[d] = "no" /\ ~conv.stopped
  /\ row' = [row EXCEPT ![d] = [NoRow EXCEPT !.state = "draft", !.post = TRUE]]
  /\ UNCHANGED <<att, reading, conv, core, left>>

-------------------------------------------------------------------------------
(* The send flow. Each action runs from one await to the next.                                                   *)

(* The undo timer, the 15-second sweep or an open client. `undoRuns` makes them share one run of a draft.        *)
ClockStarts(a, d) ==
  /\ Turn /\ a \in Free /\ Pending(d) /\ row[d].level = "undo" /\ ~conv.stopped
  /\ ~(\E o \in On(d) : att[o].by = "clock") \/ ~Has("oneRun")
  /\ row[d].age >= Elapsed \/ ~Has("window")
  /\ att' = [att EXCEPT ![a] = [Idle EXCEPT !.at = "firing", !.d = d, !.level = "undo"]]
  /\ UNCHANGED <<row, reading, conv, core, left>>

(* tryExecuteAutoUndoFlow after its permit: read the row again, then policy.                                     *)
ClockChecks(a) ==
  /\ Turn /\ att[a].at = "firing"
  /\ LET d == att[a].d IN
     IF ~Pending(d) \/ row[d].level # "undo" THEN End(a) /\ UNCHANGED row
     ELSE IF ~AutoPermit(d) \/ AutoBlocks(d)
          THEN HandBack(a, d)
          ELSE Goto(a, "checking") /\ UNCHANGED row
  /\ UNCHANGED <<reading, conv, core, left>>

(* submitAuto up to the review: delay, knowledge, snapshot, hook, channel, permit, policy, window.               *)
ChecksDone(a) ==
  /\ Turn /\ att[a].at = "checking"
  /\ LET d == att[a].d IN
     IF AutoPermit(d) /\ ~AutoBlocks(d)
     THEN (IF Has("review") THEN Goto(a, "reviewing") ELSE Goto(a, "rechecking")) /\ UNCHANGED row
     ELSE HandBack(a, d)
  /\ UNCHANGED <<reading, conv, core, left>>

(* A silent draft with no run on it was cut short by a crash or an error. The sweep gives it to the owner.       *)
SweepTakes(d) == Pending(d) /\ row[d].level = "silent" /\ On(d) = {} /\ Has("orphans")
OrphanHandedBack(d) ==
  /\ Turn /\ SweepTakes(d)
  /\ row' = Asked(d)
  /\ UNCHANGED <<att, reading, conv, core, left>>

(* A check throws. The timer, the sweep and executeAutoSend catch it and hand the draft back.                    *)
CheckThrows(a) ==
  /\ Turn /\ att[a].at \in {"firing", "checking", "rechecking"} /\ att[a].by # "owner" /\ left.error > 0
  /\ IF att[a].by = "clock" \/ Has("catch") THEN HandBack(a, att[a].d) ELSE End(a) /\ UNCHANGED row
  /\ left' = [left EXCEPT !.error = @ - 1]
  /\ UNCHANGED <<reading, conv, core>>

ReviewerApproves(a) ==
  /\ Turn /\ att[a].at = "reviewing"
  /\ att' = [att EXCEPT ![a].at = "rechecking", ![a].approved = TRUE]
  /\ UNCHANGED <<row, reading, conv, core, left>>

(* Rejected, failed, timed out or malformed: all of them count as no.                                            *)
ReviewerRefuses(a) ==
  /\ Turn /\ att[a].at = "reviewing"
  /\ LET d == att[a].d IN
     /\ row' = [(IF Has("refusal") THEN Asked(d) ELSE row) EXCEPT ![d].rejected = TRUE]
     /\ End(a)
  /\ UNCHANGED <<reading, conv, core, left>>

(* The last awaited checks. They only decide whether to try the claim; the claim asks again.                     *)
RechecksDone(a) ==
  /\ Turn /\ att[a].at = "rechecking"
  /\ IF AutoPermit(att[a].d) THEN Goto(a, "claiming") /\ UNCHANGED row ELSE HandBack(a, att[a].d)
  /\ UNCHANGED <<reading, conv, core, left>>

(* claimSubmission: one transaction. The row must be the one that was reviewed, and every rule must still hold.  *)
SameRow(a, d) ==
  /\ Pending(d) \/ ~Has("state")
  /\ row[d].level = att[a].level \/ ~Has("snapshot")
WindowPassed(a, d) == att[a].level # "undo" \/ row[d].age >= Elapsed \/ ~Has("window")
FinalGuard(a, d) ==
  IF att[a].by = "owner"
  THEN /\ ~conv.stopped /\ (conv.live \/ ~Has("observe"))
       /\ OwnerPermit(d) \/ ~Has("claimPermit")
  ELSE /\ ~AutoBlocks(d) \/ ~Has("claimPolicy")
       /\ AutoPermit(d) \/ ~Has("claimPermit")

Claim(a) ==
  /\ Turn /\ att[a].at = "claiming"
  /\ LET d == att[a].d IN
     IF SameRow(a, d) /\ WindowPassed(a, d) /\ FinalGuard(a, d) /\ ~conv.stopped
     THEN /\ row' = [row EXCEPT ![d] = [Settled(@, "submitted") EXCEPT !.wrong = @ \cup WrongNow(a, d)]]
          /\ Goto(a, "claimed")
     ELSE IF att[a].by = "owner" THEN End(a) /\ UNCHANGED row ELSE HandBack(a, d)
  /\ UNCHANGED <<reading, conv, core, left>>

(* breaker.recordAutoSend or recordHumanIntervention is the next commit, and the source writer is called right   *)
(* after it, all in the claim's tick. A crash can fall between the claim and this step.                          *)
CountAndCall(a) ==
  /\ core = "up" /\ att[a].at = "claimed"
  /\ Goto(a, "sending")
  /\ conv' = IF att[a].by = "owner" THEN [conv EXCEPT !.count = 0, !.inARow = 0]
             ELSE [conv EXCEPT !.count = IF Has("count") THEN @ + 1 ELSE @, !.inARow = @ + 1]
  /\ row' = [row EXCEPT ![att[a].d].calls = @ + 1]
  /\ UNCHANGED <<reading, core, left>>

(* A channel attempt reserves a call. Only a refusal before the irreversible post releases the reservation.     *)
(* HeldReplies models the exact checks between claiming and posting. Here any automatic preflight may decline. *)
PreflightDeclined(a) ==
  /\ Turn /\ att[a].by # "owner"
  /\ att[a].at = "sending" \/ (~Has("unwritten") /\ att[a].at = "recording")
  /\ LET d == att[a].d IN
     /\ row[d].state = "submitted"
     /\ row' = [row EXCEPT ![d].state = "draft", ![d].level = "ask", ![d].returned = TRUE,
                            ![d].calls = IF att[a].at = "sending" THEN @ - 1 ELSE @]
  /\ End(a)
  /\ UNCHANGED <<reading, conv, core, left>>

(* The source's answer, or its absence, comes back later. A lost answer does not say whether the message arrived.*)
SourceAnswers(a, arrived, told) ==
  /\ Turn /\ att[a].at = "sending"
  /\ <<arrived, told>> \in {<<TRUE, "confirmed">>, <<TRUE, "unknown">>, <<FALSE, "unknown">>, <<FALSE, "refused">>}
  /\ row' = [row EXCEPT ![att[a].d].copies = IF arrived THEN @ + 1 ELSE @]
  /\ att' = [att EXCEPT ![a].at = "recording", ![a].told = told]
  /\ UNCHANGED <<reading, conv, core, left>>

(* recordOutcome -> markOutcome: one transaction, accepts only a submitted row.                                  *)
RecordOutcome(a) ==
  /\ Turn /\ att[a].at = "recording"
  /\ LET d == att[a].d IN
     row' = IF row[d].state = "submitted"
            THEN [row EXCEPT ![d].state = att[a].told, ![d].asked = att[a].told # "unknown"] ELSE row
  /\ End(a)
  /\ UNCHANGED <<reading, conv, core, left>>

-------------------------------------------------------------------------------
(* The owner.                                                                                                    *)

OwnerDoes == Turn /\ left.owner > 0 /\ left' = [left EXCEPT !.owner = @ - 1] /\ UNCHANGED core

(* rejectDraft: cancelling a draft in its undo window also lowers the conversation by one level.                 *)
OwnerCancels(d) ==
  /\ OwnerDoes /\ Pending(d)
  /\ LET lower == row[d].level = "undo" IN
     /\ row' = [o \in Drafts |-> IF o = d THEN Settled(row[o], "denied")
                                 ELSE [row[o] EXCEPT !.levelMoved = @ \/ (lower /\ Pending(o))]]
     /\ conv' = IF lower THEN [conv EXCEPT !.level = "ask"] ELSE conv
  /\ UNCHANGED <<att, reading>>

(* SessionPreferences.apply: lowering the level or muting, and putting it back. Both move autonomy_at.           *)
OwnerSetsLevel(l) ==
  /\ OwnerDoes /\ conv.level # l
  /\ conv' = [conv EXCEPT !.level = l]
  /\ row' = [o \in Drafts |-> [row[o] EXCEPT !.levelMoved = @ \/ Pending(o)]]
  /\ UNCHANGED <<att, reading>>

(* setStopped: the stop and the downgrade of every pending automatic draft are one transaction.                  *)
OwnerStops ==
  /\ OwnerDoes /\ ~conv.stopped
  /\ conv' = [conv EXCEPT !.stopped = TRUE]
  /\ row' = [o \in Drafts |-> IF ~Pending(o) THEN row[o]
               ELSE [row[o] EXCEPT !.stopSeen = TRUE, !.returned = @ \/ (Automatic(row[o].level) /\ Has("stopHolds")),
                                   !.level = IF Automatic(@) /\ Has("stopHolds") THEN "ask" ELSE @]]
  /\ UNCHANGED <<att, reading>>

OwnerResumes ==
  /\ OwnerDoes /\ conv.stopped
  /\ conv' = [conv EXCEPT !.stopped = FALSE]
  /\ UNCHANGED <<row, att, reading>>

OwnerObserves ==
  /\ OwnerDoes /\ conv.live
  /\ conv' = [conv EXCEPT !.live = FALSE]
  /\ UNCHANGED <<row, att, reading>>

(* runApproveAndSubmitFlow up to its last await. `inFlight` allows one approval of a draft at a time.            *)
OwnerApproves(a, d) ==
  /\ OwnerDoes /\ a \in Free /\ Pending(d) /\ ~conv.stopped /\ conv.live
  /\ ~\E o \in On(d) : att[o].by = "owner"
  /\ row[d].level = "undo" => row[d].age >= Elapsed
  /\ OwnerPermit(d)
  /\ att' = [att EXCEPT ![a] = [Idle EXCEPT !.at = "claiming", !.d = d, !.by = "owner", !.level = row[d].level]]
  /\ UNCHANGED <<row, reading, conv>>

(* resendUnknown asks the source. If it shows the message, the row is settled and nothing is made. Otherwise the *)
(* old row closes and a new one asks. A source can fail to show a message that arrived. The copy keeps the link  *)
(* of a reply to its conversation.                                                                               *)
OwnerResends(d, shown) ==
  /\ OwnerDoes /\ row[d].state = "unknown" /\ On(d) = {}
  /\ shown => row[d].copies > 0 /\ Has("askFirst")
  /\ row' = IF shown THEN [row EXCEPT ![d].state = "confirmed", ![d].asked = TRUE]
            ELSE [row EXCEPT ![d] = [NoRow EXCEPT !.state = "draft", !.post = row[d].post,
                                             !.linked = row[d].linked /\ Has("link"), !.copies = row[d].copies,
                                             !.blind = row[d].blind \/ (~Has("askFirst") /\ ~row[d].asked),
                                             !.wrong = row[d].wrong]]
  /\ UNCHANGED <<att, reading, conv>>

-------------------------------------------------------------------------------
(* Time, the five-minute expiry pass, and crashes.                                                               *)

(* Any amount of time can pass at any await: the Mac sleeps with a check still pending. Older stays older.       *)
TimePasses ==
  /\ ~SameTick
  /\ \E age \in [Drafts -> InWindow..MuchLater] :
       /\ \A d \in Drafts : age[d] >= row[d].age /\ (~Pending(d) => age[d] = row[d].age)
       /\ \A d, e \in Drafts : (Pending(d) /\ Pending(e) /\ row[d].age > row[e].age) => age[d] >= age[e]
       /\ \E d \in Drafts : age[d] # row[d].age
       /\ row' = [d \in Drafts |-> [row[d] EXCEPT !.age = age[d]]]
  /\ UNCHANGED <<att, reading, conv, core, left>>

(* expireUnattendedIntents: 30 minutes from creation, for a draft that asked from the start.                     *)
Expires(d) ==
  /\ Turn /\ Pending(d) /\ ~Automatic(row[d].level) /\ row[d].age >= Overdue
  /\ ~row[d].returned \/ ~Has("keepReturned")
  /\ row' = [row EXCEPT ![d] = Settled(@, "expired")]
  /\ UNCHANGED <<att, reading, conv, core, left>>

Crash ==
  /\ core = "up" /\ left.crash > 0
  /\ core' = "down"
  /\ att' = [a \in Attempts |-> Idle]
  /\ reading' = [d \in Drafts |-> "no"]
  /\ left' = [left EXCEPT !.crash = @ - 1]
  /\ UNCHANGED <<row, conv>>

(* askOpenSends, in the sweep, once the source is connected. It never sends.                                     *)
SweepAsks(d) == row[d].state = "unknown" /\ ~row[d].asked /\ Has("ask")
SourceAsked(d, shown) ==
  /\ Turn /\ On(d) = {}
  /\ SweepAsks(d) \/ (shown /\ Has("ask") /\ row[d].state = "unknown" /\ row[d].asked)
  /\ shown => row[d].copies > 0
  /\ row' = [row EXCEPT ![d].asked = TRUE, ![d].state = IF shown THEN "confirmed" ELSE @]
  /\ UNCHANGED <<att, reading, conv, core, left>>

(* recoverOnStartup runs before any source is connected. It records "unknown", which the owner is shown.         *)
Restart ==
  /\ core = "down"
  /\ core' = "up"
  /\ row' = [d \in Drafts |->
       CASE row[d].state = "submitted" /\ Has("recovery") ->
              [row[d] EXCEPT !.state = "unknown", !.asked = FALSE]
         [] OTHER -> row[d]]
  /\ UNCHANGED <<att, reading, conv, left>>

-------------------------------------------------------------------------------
Next ==
  \/ MessageArrives
  \/ \E d \in Drafts : ReaderStarts(d) \/ PostSaved(d) \/ Expires(d) \/ OrphanHandedBack(d)
  \/ \E d \in Drafts, k \in Kinds : ReaderSaves(d, k)
  \/ \E a \in Attempts, d \in Drafts : ClockStarts(a, d) \/ OwnerApproves(a, d)
  \/ \E a \in Attempts : ClockChecks(a) \/ ChecksDone(a) \/ CheckThrows(a) \/ ReviewerApproves(a) \/ ReviewerRefuses(a)
                         \/ RechecksDone(a) \/ Claim(a) \/ CountAndCall(a) \/ PreflightDeclined(a) \/ RecordOutcome(a)
  \/ \E a \in Attempts, arrived \in BOOLEAN, told \in {"confirmed", "unknown", "refused"} : SourceAnswers(a, arrived, told)
  \/ \E d \in Drafts : OwnerCancels(d)
  \/ \E d \in Drafts, shown \in BOOLEAN : OwnerResends(d, shown) \/ SourceAsked(d, shown)
  \/ \E l \in {"auto", "ask"} : OwnerSetsLevel(l)
  \/ OwnerStops \/ OwnerResumes \/ OwnerObserves
  \/ TimePasses \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars

-------------------------------------------------------------------------------
(* The rules. Each is one plain sentence in README.md.                                                           *)

SentAtMostOnce == \A d \in Drafts : row[d].calls <= 1

Never(reason) == \A d \in Drafts : reason \notin row[d].wrong
NotAfterCancel == Never("cancelled")
NotAfterStop == Never("stopped")
NotAfterLevelChange == Never("level")
NotWhileObserving == Never("observe")
NotAfterNewerMessage == Never("newer")
NotInsideUndoWindow == Never("early")
NotAfterThirtyMinutes == Never("late")
OnlyWithReview == Never("unreviewed")

SendsInARowLimited == conv.inARow <= Limit

NoSendLeftOpen == core = "up" => \A d \in Drafts : row[d].state = "submitted" => On(d) # {}

(* A draft is with the owner, or the clock or the sweep will come for it, or a run of the send flow is on it.    *)
DraftHasAKeeper == core = "up" => \A d \in Drafts : Pending(d) => row[d].level # "silent" \/ On(d) # {} \/ SweepTakes(d)

OneReviewAtATime == \A d \in Drafts : Cardinality({a \in On(d) : att[a].at = "reviewing"}) <= 1

(* What the product took on and gave back waits for the owner or for a newer message.                            *)
NotExpiredUnseen == \A d \in Drafts : row[d].state = "expired" => ~row[d].returned

(* An unknown outcome is shown to the owner at once. The source has answered about it, or the sweep will ask.    *)
UnknownGetsAsked == core = "up" => \A d \in Drafts : row[d].state = "unknown" => row[d].asked \/ SweepAsks(d)

SecondCopyOnlyAfterAsking == \A d \in Drafts : row[d].copies >= 2 => ~row[d].blind

(* A reply put in front of the owner can be sent if nothing about the conversation has changed.                  *)
AskedDraftCanBeSent == \A d \in Drafts : Pending(d) /\ row[d].level = "ask" => row[d].linked \/ row[d].post

Symmetric == Permutations(Attempts)
=============================================================================
