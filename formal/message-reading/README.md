# A message is read once, in the right lane, or the owner is told

**Promise.** Every message from a connected conversation is stored once. One that arrived live is judged in the live lane, on material that is still current. It leads to at most one reply. If it is not read, the owner sees that.

**Harm.** Someone writes to the owner directly and the message is treated as old history, or is never judged, and nobody says so.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `MessageReading.tla` is the model, `MessageReading.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart. The model ends where a reply is handed to the outbound gate. `formal/outbound-send` goes on from there.

## Run

```sh
node formal/message-reading/check.mjs                      # everything, about 75 seconds
node formal/message-reading/check.mjs code finding-lost    # only these checks
node --test core/test/message-reading-model.test.ts        # what the model found, against the real code, about 25 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are four kinds of check:

- `code*`, `ends`, `stored`, `chart`: the code as it is, with the rules it keeps. They must hold.
- `finding-*`: the code as it is, with a rule it does not keep. The rule must break until the defect is repaired.
- `repaired*`: not the code. Every finding is taken as repaired, and all rules must hold together. This shows that the rules can be met and names a place where each repair could go.
- `broken-*`: one check taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `NothingSkipped` | The saved position never passes a message that is not stored, unless a recorded gap covers it. It is not kept by a polled source without permission to read history, see `lost`. | a pushed message moves the position of a source that catches up from history (`broken-position`) |
| `ReadOnce` | One text of a message is judged once. | handling an arrival again replaces its row (`broken-once`) |
| `JudgedOnCurrent` | A judgement is stored only if what the agent was given is unchanged. | the answer is not checked again (`broken-current-judge`) |
| `HandedOnCurrent` | A reply is handed over only if what it was written from is unchanged. | the last check before the gate is gone (`broken-handover`) |
| `OneReply` | One message leads to at most one reply, also after a crash. | an earlier reply is not looked for (`broken-previous`) |
| `AskedAtMostThreeTimes` | A message whose material keeps changing is asked about three times, and then waits. | the count is not checked (`broken-bound`) |
| `NotReadIsShown` | A live message that is not read is about to be read, or shown as not read. It is not kept in a conversation that must stay on this Mac, see `not-counted`. | a failure leaves no reason behind (`broken-said`) |
| `EveryMessageEnds` | Every stored message is judged or shown in the end. | |
| `EveryMessageIsStored` | Every message the source shows is stored in the end. | |

The last two are about progress. They follow from the rules above them and from the steps being taken at all.

## Findings

Ten orders of events break the promise or come close to it. Each one is a test of the same name in `core/test/message-reading-model.test.ts` that fails on the real Core and is marked as an expected failure.

| Finding | Rule | What happens |
|---|---|---|
| `first-scan` | `LiveStaysLive` | 1. Core starts, and an installed push source connects and goes through its history. 2. A message is pushed and stored with `live`. 3. The inbox worker calls `consider`. `SourceService` has not set `entry.mounted` yet, so no conversation is known and the entry is closed as `no_reader`. 4. The scan ends, and `registered` copies the message into `reading_items` as `history`. This holds for every message pushed during the first scan after each start. |
| `restart` | `LiveStaysLive` | 1. A live message is stored, and the inbox worker is waiting for another arrival. 2. Core dies. 3. After the start the source connects, and `registered` copies the message as `history`. 4. The worker calls `consider` with `live`, and the insert is ignored. |
| `reconnect` | `LiveStaysLive` | The same without a crash: the source drops and reconnects while the inbox worker waits. |
| `late` | `ConnectedMeansLive` | 1. Someone writes, and the source does not show it yet. 2. A poll covers that time and finds nothing. 3. The next poll finds it. Its time is before `pollWatermark`, so it is stored as history. |
| `lost` | `NothingSkipped` | As `late`, but the owner declined history or has not answered. Then a poll starts exactly where the last one ended. The message is never fetched, and no gap is recorded. |
| `edited` | `EditKeepsLane` | 1. A live message is stored. 2. The source sends it again with other text. 3. `ingest` stores the edit with `live = false`, so the new text is read as history. |
| `reply-dropped` | `NoReplyDropped` | 1. The agent has written a reply, and `readingDraft` asks the source whether it may go. 2. Something the reply was written from changes. 3. The reply is refused. 4. `readDetail` closes the stage all the same: no reply, no second try, nothing shown. |
| `not-counted` | `NotReadIsShown` | 1. A conversation must stay on this Mac, and the reader is not local. The first message is refused, and `ChatWorker.refused` stops all jobs for the conversation. 2. A live message arrives. It gets no job and so no reason, and `readingNotices` does not count it. |
| `parked` | `FailureIsTriedAgain` | One call to the source or the agent fails. The message waits until the source reconnects, Core restarts or the reader is changed. **The promise is kept**: the conversation says for two days that it was not read. But nothing tries again, although a comment in `registered` says that one failed call must not leave a message there. |
| `wait-counts` | none, only a test | Waiting and errors share `attempt_count`. After five waits the first error marks an arrival as `failed`. There is no order of events in this, so it is not in the model. |

What a message loses in the history lane: no reply is drafted (`readDetail`), and nothing says so if it is not read (`readingNotices`). It is still judged, and a task in it still becomes a matter.

## How the model maps to the code

One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it. A crash can fall between any two commits.

| Step | Code |
|---|---|
| `Stored` | `SourceRunner.ingest` in `core/connectors/source-runner.ts`: `Store.ingest`, `ChatWorker.received`, `enqueueRunnerChangeToInbox`, in one transaction |
| `Connect` | `SourceRunner.connect` up to the scan, with `recordInterruption` and `register`; `ChatWorker.registered` |
| `Registered` | `ChatWorker.registered`: `ChatQueue.seed`, `seedArtifacts`, `ReadingWork.register`, `ReadingWork.wake` |
| `ScanEnds` | `runBackfillPass`, `backfill` and `scan`; `ChatWorker.ready` and `ReadingWork.grantRestored`; on the first connection `SourceService.open` from `entry.mounted =` to `resumeProjections` |
| `Push` | `SourceRunner.live`; `advanceStream` in `Store.ingest` |
| `PollPass`, `Unseen` | `SourceRunner.pollSync`, `scan` and `pollWatermark`; where a scan starts in `backfill`, with and without `skipBackfill` |
| `EditStored` | the end of `SourceRunner.ingest`; `MessageArchive.resentEdit`; `ChatWorker.withdrawn`; `replaceRevision` in `core/reading/artifacts.ts` |
| `Drop` | `consume`, `check` and `disconnect` in `SourceRunner` |
| `WorkerWaits`, `Handle`, `Commit` | `InboxWorker.run`; `onArrival` in `core/bootstrap/inbox-arrivals.ts`; `ChatWorker.consider`; `ReadingWork.put`; `UnifiedInbox.commitBatchFenced` |
| `Planned`, `Start` | `ChatWorker.arm` and `run`; `ReadingWork.next` |
| `Answered` | `readBatch` in `core/derive/chat-reading.ts` from the answer on, with `DispatchEvidence.valid` and `ReadingWork.accept`; `readDetail` up to `readingDraft` |
| `Outdated` | `ReadingWork.outdated` |
| `HandedOver` | `readingDraft` in `core/bootstrap/proactivity.ts`, `stageReadingDraft`, and `handleInbound` in `core/sessions/inbound.ts` up to the gate |
| `StageEnds` | `readDetail` after `readingDraft`; `ReadingWork.finishStage` |
| `Fails` | the catch in `ChatWorker.run`; `ReadingWork.wait` |
| `ReadHistory` | the history slot of `ChatWorker` |
| `Shown` | `readingNotices` in `core/sessions/reading-notices.ts` |
| `Crash` | a start of Core: `UnifiedInbox.releaseLeases`, `ChatWorker.start` |
| `TriedAgain`, and what `Repair` names | not in the code |

## Bounds and assumptions

One direct conversation with two messages. Each check allows at most one crash, one drop, one arrival that makes the inbox worker wait, one failed call, one change of material and one edit. `code-changes` has three changes and no edit. `code-poll` has a source that polls and one message that shows up late.

- The source was connected before, so it has a saved position. A message written while it was away is history by design. So is one that waits at the source when a poll fails, because that is a new connection.
- A source shows a message within a minute. After that no poll goes back for it.
- A push source has no resume token and stores pushes while it scans (`watchResume: "history"`), as every push source in `packs/` does. The buffer for the others is not modelled.
- A page of history is not split. The position moves on the last page only.
- `Shown` holds for two days (`RECENT_MS`). After that the notice is gone even if the message is still not read. A notice also ends when the owner has written since.
- An edited message gets no draft: `readDetail` finds no author for it.
- The history lane is one step, and its failures are not shown.
- The owner does not change settings, sign in again or restart the source by hand. Each of those clears the waits.

**Left out:** group conversations and the wake rules, digests and briefings, what the agent answers, tasks that wait for others (`task-gate.ts`), follow-ups, allowances (they are shown and wake by a timer), mute (excluded by rule), withdrawn messages, ambient reading, a change of the grant, several sources, and how an entry waits when its source is not mounted at all.
