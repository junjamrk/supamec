---
name: verify-message-reading
description: Check that a message from a connected conversation is stored once, stays live if it arrived live, is judged on current material, gets at most one reply, and is shown to the owner if it is not read. Use before finishing any change to core/connectors/source-runner.ts, inbox-worker.ts, unified-inbox.ts or source-service.ts, core/derive/chat-worker.ts or chat-reading.ts, core/reading/work.ts, twin.ts, detail.ts, draft.ts, evidence.ts or artifacts.ts, core/storage/chat-intake.ts, core/sessions/inbound.ts or reading-notices.ts, or core/bootstrap/inbox-arrivals.ts.
---

# Verify how a message is read

A TLA+ model in `formal/message-reading/` describes the steps between a source, the store, the inbox worker and the reader, up to the reply that goes to the outbound gate. TLC tries every order of those steps. `formal/message-reading/README.md` has the rules, what the model found, the table from model step to function, and what is left out.

The model does not read the code. If you change the code and only rerun the model, a pass means nothing. Follow the steps in order.

## 1. Does the change touch verified code?

```sh
git diff 2ade8e72 -- $(sed -n 's/^- `\(core[^`]*\)`.*/\1/p' .claude/skills/verify-message-reading/SKILL.md)
```

Covered code, last confirmed against the model at **sync commit `2ade8e72`**:

- `core/connectors/source-runner.ts`: `ingest`, `register`, `live`, `consume`, `recordInterruption`, `disconnect`, `backfill`, `scan`, `connect`, `runBackfillPass`, `pollSync`, `replayLate`, `repairKnownGap`, `check`
- `core/connectors/source-runner-helpers.ts`: `enqueueRunnerChangeToInbox`, `resolveDeclaredHistoryBounds`
- `core/connectors/source-service.ts`: `open`, `managesInbound`
- `core/connectors/source-store.ts`: `get`
- `core/connectors/inbox-worker.ts`: all of it
- `core/connectors/unified-inbox.ts`: `enqueueBatch`, `releaseLeases`, `leaseNextDomainBatch`, `commitBatchFenced`, `nextWakeAtMs`
- `core/contracts/plan-to-nine.ts`: `SourceReceipt`, `DeferredInboxEntry`, `InboxBatchCommitInput`
- `core/storage/migrations/110-reading-poll-replay.ts`: the live poll interval and cursor
- `core/storage/source-erasure.ts`: `eraseSourceEvents` for the poll cursor
- `core/storage/store.ts`: `ingest`, `finishPage`, `recordPageGaps`, `gap`
- `core/storage/chat-intake.ts`: `seed`, `put`, `liveArrivalsSQL`, `unplacedLiveSQL`, `liveArrivals`, `arrivedLive`
- `core/storage/message-context.ts`: `resentEdit`
- `core/reading/work.ts`: `renew`, `register`, `put`, `next` for "judge" and "deep", `finishStage`, `wait`, `retryFailed`, `forgetFailures`, `withhold`, `outdated`, `grantRestored`, `wake`, `exclude`, `accept`
- `core/reading/twin.ts`: `pages`, `twinPages`, `pagesHold`
- `core/reading/detail.ts`: `readDetail`
- `core/reading/draft.ts`: `stageReadingDraft`
- `core/reading/evidence.ts`: `DispatchEvidence.valid`, `confirmed`
- `core/reading/artifacts.ts`: `replaceRevision`, `seedArtifacts`
- `core/derive/chat-worker.ts`: `registered`, `takeLiveArrivals`, `ready`, `withdrawn`, `received`, `consider`, `verifiedRows`, `refuse`, `start`, `resume`, `arm`, `run`
- `core/derive/chat-lanes.ts`: `open`, `live`
- `core/derive/chat-reading.ts`: `prepare`, `renewedSubjects`, `background`, `readBatch`, and `extract` for "deep"
- `core/sessions/inbound.ts`: `handleInbound` with `prepared`, up to `executeAutoSend`, and what it does with the draft after that
- `core/api/routes/sessions.ts`: `handleSessions` for reading notices
- `core/sessions/reading-notices.ts`: `readingNotices`
- `core/bootstrap/inbox-arrivals.ts`: `onArrival`, `awaitsSource`
- `core/bootstrap/connectors.ts`: `createRunner`, `mounting`
- `core/bootstrap/reading.ts`: `scopeFor`, `mount`
- `core/bootstrap/proactivity.ts`: `readingDraft`, `inboundFor`

Also look for new code that writes `reading_items`, `chat_work` or `inbox_entries`, moves a saved position, or calls `readingDraft`. If neither applies, stop here and say so.

## 2. Bring the model in line with the code

Find each changed function in the table "How the model maps to the code" in the README and read that step in `formal/message-reading/MessageReading.tla` beside the new code. Ask:

- Is there a new `await` that can really wait (the source, the agent, a timer)? Then one step becomes two.
- Did a check move, appear or go away? Move, add or remove it in the step. For a check named in `Break`, make the step do what it does with that name set, and take the name away. If you removed it only to try, put its name in `Break` in `MessageReading.cfg`.
- Does another path write the lane of a message? `INSERT OR IGNORE` means that the first one wins. Add it as a step.
- Is there a new reason to wait? Say what clears it, and whether `readingNotices` has words for it.

Write the model from the code before you run it. Do not shape it by what passes. If nothing in the model has to change, say why.

## 3. Run

```sh
node formal/message-reading/check.mjs
npm run core:test -- core/test/message-reading-model.test.ts core/test/slow-agent.test.ts core/test/source-delivery.test.ts core/test/source-history.test.ts core/test/source-inbox.test.ts core/test/inbox-and-timers.test.ts core/test/reading-notices.test.ts
```

The first takes about two minutes. It must end with "All … checks ended as expected". The first run downloads the checker into a cache outside the repository and honours `HTTPS_PROXY`.

## 4. Read the result

- **`UNEXPECTED` with a rule that breaks.** Get its path in plain words with the `/statechart` skill. Give it `formal/message-reading/MessageReading.tla`, the view `formal/message-reading/view.mjs`, an output folder outside the repository, the two variables printed by `sh formal/tools.sh`, and the config printed by `node formal/message-reading/check.mjs --cfg <name>`. The view follows message 1 only; when the path is about message 2 leave the view out.
- **Bug or modelling error?** Go through the path one step at a time in the real code. If every step can happen, it is a bug in the change: report the path, or play it in `core/test/message-reading-model.test.ts`. If a step cannot happen, the model is wrong: fix that step and say what was wrong. Never weaken a rule to make it hold.
- **A finding test fails.** Replay the failing order. The README names the guard and its commit.
- **You found and repaired a new defect.** Play it in `core/test/message-reading-model.test.ts`. Make the step do what the code now does, put the rule into `MessageReading.cfg` so that every `code*` check asks for it, and add a `Break` name with a `broken-*` check that takes the repair out again.
- **`UNEXPECTED` on a `broken-*` check that holds.** The rule can no longer fail, so its pass proves nothing. Find out why before you go on.

A rule may change only if the promise changed on purpose. Name the evidence for that.

## 5. Finish

When the model describes the code at your commit and every check ends as expected, update the function names above and the README, and set the sync commit in this file (it appears twice) to the commit that holds the code you confirmed. Do not move it otherwise. In your report, say what you changed in the model, what holds, and what the model still leaves out.

After changes that skipped this skill, use `/pstack:maintain-formal-verification-skill`.
