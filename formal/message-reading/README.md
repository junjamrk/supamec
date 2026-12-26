# A message is read once, in the right lane, or the owner is told

**Promise.** Every message from a connected conversation is stored once. One that arrived live is judged in the live lane, on material that is still current. It leads to at most one reply. If it is not read, the owner sees that.

**Harm.** Someone writes to the owner directly and the message is treated as old history, or is never judged, and nobody says so.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `MessageReading.tla` is the model, `MessageReading.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart. The model ends where a reply is handed to the outbound gate. `formal/outbound-send` goes on from there.

## Run

```sh
node formal/message-reading/check.mjs                      # everything, about two minutes
node formal/message-reading/check.mjs code broken-lost     # only these checks
npm run core:test -- core/test/message-reading-model.test.ts        # what the model found, against the real code, about 15 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are two kinds of check:

- `code*`, `ends*`, `stored`, `chart`: the code as it is, within different bounds. Every rule must hold.
- `broken-*`: one check or one repair taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `NothingSkipped` | The saved position never passes a message that is not stored, unless a recorded gap covers it. | a pushed message moves the position of a source that catches up from history (`broken-position`), or a poll starts where the last one ended (`broken-lost`) |
| `ReadOnce` | One text of a message is judged once. | handling an arrival again replaces its row (`broken-once`) |
| `JudgedOnCurrent` | A judgement is stored only if what the agent was given is unchanged. | the answer is not checked again (`broken-current-judge`) |
| `HandedOnCurrent` | A reply is handed over only if what it was written from is unchanged. | the last check before the gate is gone (`broken-handover`) |
| `OneReply` | One message leads to at most one reply, also after a crash. | an earlier reply is not looked for (`broken-previous`) |
| `AskedAtMostThreeTimes` | A message whose material keeps changing is asked about three times, and then waits. | the count is not checked (`broken-bound`) |
| `NotReadIsShown` | A live message that is not read is about to be read, or shown as not read. | a failure leaves no reason behind (`broken-said`), or a refused conversation gives none (`broken-not-counted`) |
| `LiveStaysLive` | What arrived live is never read as history. | the inbox does not wait for the source (`broken-first-scan`), or registering does not look at how it arrived (`broken-restart`, `broken-reconnect`) |
| `ConnectedMeansLive` | What was written while the source was connected is live, however late the source shows it. | its time decides (`broken-late`) |
| `EditKeepsLane` | An edit of a live message is live. | `broken-edited` |
| `NoReplyDropped` | A reply that is refused because something changed leaves its message open. | `broken-reply-dropped` |
| `RetriesEnd` | While the source stays connected, one stage of one message fails at most four times: once, and three times by time. | `broken-retries` |
| `EveryLiveMessageEnds` | What arrived live is judged or shown in the end, also where nobody may read it. | |
| `FailureIsTriedAgain` | Where it may be read, every message is judged in the end. A failed call needs no reconnect for that. | nothing tries again (`broken-parked`) |
| `EveryMessageIsStored` | Every message the source shows is stored in the end. | |

The last three are about progress.

## Findings, all repaired

Ten orders of events broke the promise or came close to it. Each one is a test of the same name in `core/test/message-reading-model.test.ts` on the real Core, and each has a `broken-*` check of the same name that takes the repair out again.

| Finding | What went wrong | Repair | Commit |
|---|---|---|---|
| `first-scan` | A message pushed during the first scan after a start had no conversation yet. Its inbox entry was closed, and `registered` read it as history. | Its entry waits until the source is mounted (`awaitsSource`). | `69b5fee7` |
| `restart`, `reconnect` | `registered` ran before the inbox worker took a live message, and copied it as history. | The inbox entry keeps how a message arrived. `takeLiveArrivals` gives it its place from there, and `ReadingWork.register` leaves it alone. | `69b5fee7` |
| `edited` | The new text of a live message, sent under the same id, was stored as history. | `ingest` gives an edit the lane of what it replaces. | `69b5fee7` |
| `late` | A polled source showed a message one poll late. Its time was before that poll, so it was history. | A scan that continues the last one finds only what is new. Time decides only in a scan that also reads old history. | `fe676686` |
| `lost` | As `late`, without permission to read history: the next poll started where the last one ended and never asked for it. | Every poll goes back a minute, never past the moment the owner's permission starts. | `fe676686` |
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
| `Armed` | the start of `ChatWorker.arm`; `ReadingWork.withhold` |
| `ScanEnds` | `runBackfillPass`, `backfill` and `scan`; `ChatWorker.ready` and `ReadingWork.grantRestored`; on the first connection `SourceService.open` from `entry.mounted =` to `resumeProjections` |
| `Push` | `SourceRunner.live`; `advanceStream` in `Store.ingest` |
| `PollPass`, `Unseen` | `SourceRunner.pollSync`; `continues` and `caughtUpAt` in `scan`; where a scan starts in `backfill`, with and without `skipBackfill` |
| `EditStored` | the start and the end of `SourceRunner.ingest`; `ChatQueue.arrivedLive`; `MessageArchive.resentEdit`; `ChatWorker.withdrawn`; `replaceRevision` in `core/reading/artifacts.ts` |
| `Drop` | `consume`, `check` and `disconnect` in `SourceRunner` |
| `WorkerWaits`, `Handle`, `Commit` | `InboxWorker.run`; `onArrival` and `awaitsSource` in `core/bootstrap/inbox-arrivals.ts`, with `mounting` from `createRunner`; `ChatWorker.consider`; `ReadingWork.put`; `UnifiedInbox.commitBatchFenced` |
| `Planned`, `Start` | `ChatWorker.arm` and `run`; `ReadingWork.next` |
| `Answered` | `readBatch` in `core/derive/chat-reading.ts` from the answer on, with `DispatchEvidence.valid` and `ReadingWork.accept`; `readDetail` up to `readingDraft` |
| `Outdated` | `ReadingWork.outdated` |
| `HandedOver` | `readingDraft` in `core/bootstrap/proactivity.ts`, `stageReadingDraft`, and `handleInbound` in `core/sessions/inbound.ts` up to the gate |
| `TakenBack` | the end of `handleInbound`, where `prepared.current()` is asked once more; `previous` there lets the next one through |
| `StageEnds` | `readDetail` after `readingDraft`; `ReadingWork.finishStage` |
| `Fails` | the catch in `ChatWorker.run`; `ReadingWork.wait` |
| `ReadHistory` | the history slot of `ChatWorker` |
| `Shown` | `readingNotices` in `core/sessions/reading-notices.ts` |
| `Crash` | a start of Core: `UnifiedInbox.releaseLeases`, `ChatWorker.start` |
| `TriedAgain` | `ReadingWork.retryFailed`, from the timer in `ChatWorker.arm` |

## Bounds and assumptions

One direct conversation with two messages. Each check allows at most one crash, one drop, one arrival that makes the inbox worker wait, one failed call, one change of material and one edit. `code-changes` has three changes and no edit. `code-poll` has a source that polls and one message that shows up late. `code-private` has a conversation nobody may read, and `code-failures` six failed calls in a row.

- The source was connected before, so it has a saved position. A message written while it was away is history by design. So is one that waits at the source when a poll fails, because that is a new connection.
- A source shows a message within a minute. After that no poll goes back for it. The same goes for one written in the minute before the owner first connected and declined history: it is before their permission starts.
- A push source has no resume token and stores pushes while it scans (`watchResume: "history"`), as every push source in `packs/` does. The buffer for the others is not modelled.
- A page of history is not split. The position moves on the last page only.
- `Shown` holds for two days (`RECENT_MS`). After that the notice is gone even if the message is still not read. A notice also ends when the owner has written since.
- An edited message gets no draft: `readDetail` finds no author for it.
- The history lane is one step, and its failures are not shown.
- The owner does not change settings, sign in again or restart the source by hand. Each of those clears the waits. After signing in again Core knows a message under a new grant, and what was still unread becomes history.
- An inbox entry whose handling fails five times is given up. The message is read as live at the next reconnect, and until then nothing says so.
- How often a message was asked about or failed is kept in memory, and starts again with Core.

**Left out:** group conversations and the wake rules, digests and briefings, what the agent answers, tasks that wait for others (`task-gate.ts`), follow-ups, allowances (they are shown and wake by a timer), mute (excluded by rule), withdrawn messages, ambient reading, a change of the grant, several sources, and how an entry waits when its source is not mounted at all.
