# A message is read once, in the right lane, or the owner is told

**Promise.** Every message from a connected conversation is stored once. One that arrived live is judged in the live lane, on material that is still current. It leads to at most one reply. If it is not read, the owner sees that.

**Harm.** Someone writes to the owner directly and the message is treated as old history, or is never judged, and nobody says so.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `MessageReading.tla` is the model, `MessageReading.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart. The model ends where a reply is handed to the outbound gate. `formal/outbound-send` goes on from there.

## Run

```sh
node formal/message-reading/check.mjs                      # everything, about two minutes
node formal/message-reading/check.mjs code broken-lost     # only these checks
npm run core:test -- core/test/message-reading-model.test.ts        # what the model found, against the real code, about 25 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are two kinds of check:

- `code*` and `chart` check invariants. `ends*`, `stored`, `arrival-retried`, `signed-in` and `replayed` check progress under fairness assumptions.
- `broken-*`: one check or one repair taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `NothingSkipped` | The saved position never passes a message that is not stored, unless a recorded gap covers it. | a pushed message moves the position of a source that catches up from history (`broken-position`), or a poll starts where the last one ended (`broken-lost`) |
| `ReadOnce` | One revision is judged once under the same account grant. | handling an arrival again replaces its row (`broken-once`) |
| `JudgedOnCurrent` | A judgement is stored only if what the agent was given is unchanged. | the answer is not checked again (`broken-current-judge`) |
| `HandedOnCurrent` | A reply is handed over only if what it was written from is unchanged. | the last check before the gate is gone (`broken-handover`) |
| `OneReply` | One message leads to at most one reply, also after a crash. | an earlier reply is not looked for (`broken-previous`) |
| `AskedAtMostThreeTimes` | A message whose material keeps changing is asked about three times, and then waits. | the count is not checked (`broken-bound`) |
| `NotReadIsShown` | A live message that is not read is about to be read, or shown as not read. | a failure leaves no reason behind (`broken-said`), the inbox gives up (`broken-arrival`), or a refused conversation gives no reason (`broken-not-counted`) |
| `ArrivalWaitIsShown` | After five failed attempts to hand a live arrival to the reader, the conversation shows the wait until the handoff succeeds. | the notice is missing (`broken-notice`) |
| `LiveStaysLive` | What arrived live is never read as history. | the inbox does not wait for the source (`broken-first-scan`), or registering does not look at how it arrived (`broken-restart`, `broken-reconnect`), or a sign-in forgets a queued arrival or pending work (`broken-sign-in-inbox`, `broken-sign-in-work`) |
| `ConnectedMeansLive` | What was written while the source was connected is live, however late the source shows it. | its time decides (`broken-late`, `broken-replay-lane`) |
| `EditKeepsLane` | An edit of a live message is live. | `broken-edited` |
| `NoReplyDropped` | A reply that is refused because something changed leaves its message open. | `broken-reply-dropped`, `broken-level` |
| `RetriesEnd` | While the source stays connected, one stage of one message fails at most four times: once, and three times by time. | `broken-retries` |
| `EveryLiveMessageEnds` | What arrived live is judged or shown in the end, also where nobody may read it. | |
| `FailureIsTriedAgain` | Where it may be read, every message is judged in the end. A failed call needs no reconnect for that. | nothing tries again (`broken-parked`) |
| `EveryMessageIsStored` | Every message the source shows is stored in the end. | the replay cursor never reaches an older window (`broken-replay`) |

The last three are about progress.

## Findings, all repaired

The test names in `core/test/message-reading-model.test.ts` match the rows below. They run the real Core, with a scripted source and scripted agent responses.

| Finding | What went wrong | Repair | Commit |
|---|---|---|---|
| `first-scan` | A message pushed during the first scan after a start had no conversation yet. Its inbox entry was closed, and `registered` read it as history. | Its entry waits until the source is mounted (`awaitsSource`). | `69b5fee7` |
| `restart`, `reconnect` | `registered` ran before the inbox worker took a live message, and copied it as history. | The inbox entry keeps how a message arrived. `takeLiveArrivals` gives it its place from there, and `ReadingWork.register` leaves it alone. | `69b5fee7` |
| `edited` | The new text of a live message, sent under the same id, was stored as history. | `ingest` gives an edit the lane of what it replaces. | `69b5fee7` |
| `late` | A polled source showed a message one poll late. Its time was before that poll, so it was history. | A scan that continues the last one finds only what is new. Time decides only in a scan that also reads old history. | `fe676686` |
| `lost` | As `late`, without permission to read history: the next poll started where the last one ended and never asked for it. | Every poll goes back a minute, never past the moment the owner's permission starts. | `fe676686` |
| `late`, `lost` beyond the first minute | Once the poll cursor passed the overlap, a delayed message was missed. After a restart it could also be read as history. | `replayLate` keeps a separate live interval for each account grant and stream. It revisits recent and older windows without changing the forward cursor. | `69efb2ae`, `2ade8e72` |
| `sign-in` | Registering a new grant for the same account seeded both queued and unread messages as history. | Keep the original arrival and verify its evidence under the new grant. The old grant cannot authorize a reply. | `cfc87331` |
| `arrival` | Five handler exceptions left the message waiting silently for a reconnect. | The inbox records the count and next retry under one lease. The conversation shows how many messages are waiting. | `cfea00d0` |
| `level` | Omitting the session level from the reader's snapshot lost a draft when the owner changed the level during handoff. | The existing `pagesHold` check already covers the level. The replay changes it through the session API as the gate returns. | `032995a8` |
| `reply-dropped` | Something a reply was written from changed before the handover. The reply was refused and the message closed. | The refusal is told apart from "no reply wanted", and the message is asked about again, three times at most. The same goes for a draft taken back just after the gate. | `5a1b5d39` |
| `not-counted` | After a conversation was refused, a new live message got no job and so no reason. | `arm` gives each one its reason (`withhold`). | `824ba065` |
| `parked` | After one failed call a message waited for a reconnect or a restart. | It is tried again after 1, 5 and 30 minutes. It is shown as not read in between. | `ae8f00a8` |
| `wait-counts` | Waiting and errors shared `attempt_count`, so an arrival that had waited was given up at its first error. | `failure_count`. There is no order of events in this, so it has no check, only the test. | `48c0c449` |

What a message loses in the history lane: no reply is drafted (`readDetail`), and nothing says so if it is not read (`readingNotices`). It is still judged, and a task in it still becomes a matter.

## How the model maps to the code

One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it. A crash can fall between any two commits.

| Step | Code |
|---|---|
| `Stored` | `SourceRunner.ingest` in `core/connectors/source-runner.ts`: `Store.ingest`, `ChatWorker.received`, `enqueueRunnerChangeToInbox`, in one transaction. The entry's `receipt.live` is the lane |
| `Connect` | `SourceRunner.connect` up to the scan, with `recordInterruption` and `register`; `ChatWorker.registered` |
| `Registered` | `ChatWorker.registered`: `ChatQueue.seed`, `seedArtifacts`, `takeLiveArrivals`, `ReadingWork.register`, `ReadingWork.wake` |
| `SignIn`, `Renewed` | `ChatQueue.liveArrivals`, `ChatWorker.consider` and `ReadingWork.renew` inside registration. `verifiedRows` checks permission before reading |
| `Armed` | the start of `ChatWorker.arm`; `ReadingWork.withhold` |
| `ScanEnds` | `runBackfillPass`, `backfill` and `scan`; `ChatWorker.ready` and `ReadingWork.grantRestored`; on the first connection `SourceService.open` from `entry.mounted =` to `resumeProjections` |
| `Push` | `SourceRunner.live`; `advanceStream` in `Store.ingest` |
| `PollPass`, `Unseen` | `SourceRunner.pollSync`; `continues` and `caughtUpAt` in `scan`; where a scan starts in `backfill`, with and without `skipBackfill` |
| `Age`, `ReplayPass` | `SourceRunner.replayLate` and `scan` for range polls. Migration `110-reading-poll-replay` stores the cursor. `eraseSourceEvents` removes it |
| `EditStored` | the start and the end of `SourceRunner.ingest`; `ChatQueue.arrivedLive`; `MessageArchive.resentEdit`; `ChatWorker.withdrawn`; `replaceRevision` in `core/reading/artifacts.ts` |
| `Drop` | `consume`, `check` and `disconnect` in `SourceRunner` |
| `WorkerWaits`, `Handle`, `Commit` | `InboxWorker.run`; `onArrival` and `awaitsSource` in `core/bootstrap/inbox-arrivals.ts`, with `mounting` from `createRunner`; `ChatWorker.consider`; `ReadingWork.put`; `UnifiedInbox.commitBatchFenced` |
| `ArrivalFails` | `InboxWorker.run` and `UnifiedInbox.commitBatchFenced` keep live receipts queued. `releaseLeases` also recovers live entries that older builds left failed |
| `Planned`, `Start` | `ChatWorker.arm` and `run`; `ReadingWork.next` |
| `Answered` | `readBatch` in `core/derive/chat-reading.ts` from the answer on, with `DispatchEvidence.valid` and `ReadingWork.accept`; `readDetail` up to `readingDraft` |
| `LevelChanged`, `Reask` | `background` in `chat-reading.ts` checks `twinPages` with `pagesHold`. `stageReadingDraft` and `readDetail` distinguish obsolete material from an intentional refusal |
| `Outdated` | `ReadingWork.outdated` |
| `HandedOver` | `readingDraft` in `core/bootstrap/proactivity.ts`, `stageReadingDraft`, and `handleInbound` in `core/sessions/inbound.ts` up to the gate |
| `TakenBack` | the end of `handleInbound`, where `prepared.current()` is asked once more; `previous` there lets the next one through |
| `StageEnds` | `readDetail` after `readingDraft`; `ReadingWork.finishStage` |
| `Fails` | the catch in `ChatWorker.run`; `ReadingWork.wait` |
| `ReadHistory` | the history slot of `ChatWorker` |
| `Shown` | `handleSessions` supplies the conversation streams and account to `readingNotices`, including the `arrival_retry` count |
| `Crash` | a start of Core: `UnifiedInbox.releaseLeases`, `ChatWorker.start` |
| `TriedAgain` | `ReadingWork.retryFailed`, from the timer in `ChatWorker.arm` |

## Bounds and assumptions

The base check has one direct conversation, two messages and at most one crash, drop, slow inbox entry, failed call, material change and edit. Smaller checks add up to two sign-ins, three level changes, six failed calls, six failed arrivals or three replay windows. `code-private` covers refusal to read on a remote agent. `check.mjs` lists the exact combinations.

- The source was connected before and has a saved position. A message first seen during the initial history scan can be historical. A continued live poll stays live across a restart.
- Range polls revisit at most one additional hour per stream per minute. They alternate the most recent hour with successively older hours, down to the first live poll or the current consent boundary, whichever is later. The cursor advances after a whole range succeeds. TLC checks a finite cycle with the same alternation. Progress requires the source to keep serving the message and the worker to keep polling.
- The model starts within the permitted interval. The `lost` replay separately tests that a message before consent is excluded. Snapshot-only sources and sources that have stopped serving a message cannot be recovered through a range query.
- A push source has no resume token and stores pushes while it scans (`watchResume: "history"`). The buffer for other push sources and pagination within one range are outside the model.
- A sign-in keeps the same owner, connector, member and conversation. Only unfinished live work is transferred. Judgments are scoped to a grant. Source evidence is checked again and a reply already handed over still counts.
- A failed live arrival is retried after five seconds for the first four failures, then after one, five and thirty minutes, repeating at thirty minutes. Its count is visible from the fifth failure until the reader takes it. For failures inside the reader, notices cover two days (`RECENT_MS`) or until the owner replies. The model represents timer expiry as a step without modelling elapsed time.
- An edited message gets no draft. The history lane is one step and its failures are not shown. Counts of changed material and failed reader calls restart with Core.

The model leaves out group conversations, wake rules, digests, briefings, agent content, tasks, follow-ups, allowance timers, muting, withdrawals, ambient reading, switching to a different account, multiple sources and a source that never mounts.
