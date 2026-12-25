# Sending as the owner

**Promise.** A message goes out in the owner's name at most once per draft, and only while everything that permitted it still holds at the moment of the claim. A draft that cannot be sent is handed to the owner, not lost.

**Harm.** Someone receives a message the owner took back, a second copy, or an answer to a question that has moved on. It cannot be recalled. Or a reply the owner thinks is handled never leaves and nobody says so.

The risk is the order of events: a minute of undo window, a review of up to 30 seconds and several source calls lie between writing a draft and sending it, and Core can stop anywhere in between. `OutboundSend.tla` is a TLA+ model of that flow. TLC, its checker, tries every order within the bounds below.

## Run

```sh
node formal/outbound-send/check.mjs          # every check, about two minutes
node formal/outbound-send/check.mjs code     # the code as it is, about 20 seconds
node --test core/test/outbound-send-order.test.ts   # the same steps on the real code
```

The first run downloads the pinned checker and a Java runtime into a per-user cache (`formal/tools.sh`, honours `HTTPS_PROXY`). The tests need Node 24.15 or later.

`check.mjs` exits 0 when every check ends as it should. There are four kinds:

- `code`, `posts`, `breaker`, `no-crash`: the code as it is, and the rules it keeps.
- `finding-*`: the code as it is, and a rule it breaks. The check is as expected while the defect exists.
- `broken-*`: one guard taken out. Each kept rule is shown failing here, so a pass means something.
- `repaired*`: every finding repaired in the model. All rules hold, so no further defect hides behind the known ones.

`OutboundSend.cfg` holds the bounds and the kept rules; the other configs are derived from it.

## The rules

Kept by the code:

| Rule | In plain words |
|---|---|
| `SentAtMostOnce` | The source is called at most once for one stored draft, across restarts. |
| `NotAfterCancel`, `NotAfterEdit`, `NotAfterStop` | Nothing is claimed after the owner cancelled it, edited it, or stopped all sending, even if sending was resumed. |
| `NotAfterLevelChange` | Nothing goes by itself after the conversation was lowered or muted, even if that was undone. |
| `NotWhileObserving` | Nothing is claimed while live sending is off. |
| `NotAfterNewerMessage` | A reply is not claimed once a newer message is stored. |
| `NotInsideUndoWindow` | A reply with an undo window is not claimed within its 60 seconds. |
| `OnlyWithReview` | What goes by itself was approved by the reviewer in exactly that wording, and no review had refused it before. |
| `SendsInARowLimited` | Automatic sends in a row stay within the breaker's limit. |
| `NoSendLeftOpen` | After a restart no claimed draft stays open. |

Broken by the code today, each with its finding below: `NotAfterThirtyMinutes`, `DraftHasAKeeper`, `NotExpiredUnseen`, `SourceAskedBeforeUnknown`, `SecondCopyOnlyAfterAsking`, `AskedDraftCanBeSent`.

The rules judge the claim. A cancel after the claim is too late by design.

## Findings

Each was replayed on the real code in `core/test/outbound-send-order.test.ts`, as a test that is expected to fail in one stated way.

1. **`finding-silent-restart`: a silent reply disappears after a restart.** (1) A reply is saved on the silent level. (2) The review starts. (3) Core stops. (4) Core starts. The timers and the sweep take only drafts with an undo window (`undo.ts` `pendingSessionSend`), reading the message again finds the draft and returns (`inbound.ts` `handleInbound`), and the owner's list leaves silent drafts out (`cards.ts` `pendingCards`). After 30 minutes it expires. It can be seen only by opening that conversation within the 30 minutes; nothing points there.
2. **`finding-silent-error`: the same without a restart.** (1) A silent reply is saved. (2) A check before the claim throws. The timer and the sweep catch that and hand the draft back (`gate.ts` `holdFailed`); `executeAutoSend` does not.
3. **`finding-late`: a reply can go out hours late.** (1) A reply passes its undo window. (2) The gate finds it younger than 30 minutes and starts its checks. (3) The Mac sleeps while the gate waits out the source's sending interval, the review or a source call. (4) It wakes, the remaining checks pass, and the reply is claimed. The age is asked once, in `tryExecuteAutoUndoFlow`, and not in the claim. A newer message still blocks it. Silent replies have no age limit anywhere in the gate.
4. **`finding-handback`: a draft handed back expires at once.** (1) A reply waits out its undo window while the Mac sleeps past 30 minutes. (2) The gate hands it to the owner. (3) The next expiry pass, at most five minutes later and possibly in the same second, denies it, because `expireUnattendedIntents` counts from when it was written and not from when it was handed back.
5. **`finding-never-asked`: after a crash during a send, the source is not asked.** (1) A draft is claimed. (2) Core stops before the outcome is stored. (3) Core starts. `recoverOnStartup` runs in `bootstrap/connectors.ts`, before any source writer is registered in `bootstrap/runtime.ts`, so `router.reconcile` answers "unknown" by itself, also when the message arrived. Nothing asks later. Running it later is not enough: the Slack, Telegram and `office-sources/session.ts` connectors keep what they sent in memory only and would answer "unknown" too.
6. **`finding-second-copy`: resending a scheduled post after that delivers it twice.** Steps 1 to 3 of finding 5 with a post from a scheduled task that did arrive, then (4) the owner picks "resend" and (5) approves. The new row has a new key, so the source cannot recognise it.
7. **`finding-resend`: a resent reply can never be sent.** (1) A reply ends as unknown. (2) The owner picks "resend". (3) The new draft is on their list. (4) Approving it fails with "Session delivery unavailable", because `gate.ts` `resolveUnknown` does not copy `sourceReply` and `currentReply` refuses a reply without it. That accident is also what keeps finding 6 away from replies: repair 5 before 7.

## What is modelled

One step of the model is one stretch of code without an `await`, or one commit where a crash can fall in between. Core is one process with synchronous SQL, so nothing else runs inside such a stretch.

| Step | Code |
|---|---|
| `ReaderStarts`, `ReaderSaves` | `core/sessions/inbound.ts` `handleInbound`; `core/outbound/gate.ts` `executeAutoSend`; `gate-drafts.ts` `buildAndSaveDraftFlow` |
| `PostSaved` | `core/bootstrap/execute-automation.ts` `reviewInChat` |
| `ClockStarts` | `gate.ts` `startUndoTimers`, `sweepAutoUndo`; the sweep's 15 seconds in `core/bootstrap/timers-and-routines.ts` |
| `ClockChecks` | `gate-flows.ts` `tryExecuteAutoUndoFlow`, after its permit |
| `ChecksDone`, `CheckThrows` | `gate-flows.ts` `submitAuto`, up to the review; `gate.ts` `holdFailed` |
| `ReviewerApproves`, `ReviewerRefuses` | `submitAuto`, the call to `reviewBeforeAutoSend` and its verdict |
| `RechecksDone` | `submitAuto`, between the review and the claim |
| `Claim` | `intents.ts` `claimSubmission`, with `atomicFinalGuard` or `manualGuard` from `gate-flows.ts` |
| `CountAndCall` | `breaker.ts` `recordAutoSend`, `recordHumanIntervention`; `gate-helpers.ts` `dispatchSubmitted`, same tick |
| `SourceAnswers`, `RecordOutcome` | `core/connectors/source-delivery.ts` `write`; `gate-helpers.ts` `recordOutcome`; `intents.ts` `markOutcome` |
| `HandBack` | `gate-flows.ts` `autoRefusal`; `intents.ts` `downgradeToAsk` |
| `OwnerCancels`, `OwnerEdits` | `gate.ts` `rejectDraft`; `intents.ts` `markRejectedExplicit`, `editDraftBody` |
| `OwnerSetsLevel` | `core/sessions/state.ts` `SessionPreferences.apply` (level and mute both move `autonomy_at`) |
| `OwnerStops`, `OwnerResumes`, `OwnerObserves` | `intents.ts` `setStopped`; `gate.ts` `setRuntimeMode` |
| `OwnerApproves` | `gate-flows.ts` `runApproveAndSubmitFlow`; `gate.ts` `approveAndSubmit` |
| `OwnerResends` | `gate.ts` `resolveUnknown`; `intents.ts` `resubmitUnknown` |
| `Expires` | `core/policy/gate.ts` `expireUnattendedIntents` |
| `Restart` | `gate-flows.ts` `recoverOnStartupFlow`; `router.ts` `reconcile`; its place in `core/bootstrap/connectors.ts` |
| `PolicyBlocks` | `gate-flows.ts` `autoPolicyBlock` |
| `AutoPermit`, `OwnerPermit` | `core/sessions/authority.ts` `sessionAllowed`; `reply-context.ts` `currentReply` |

`TimePasses` lets any amount of time go by at any await, because a deadline compares wall-clock time while a promise survives the Mac's sleep.

## Bounds

One conversation, two drafts, one newer message, two runs of the send flow at once, one crash and restart, two owner actions (three in `finding-second-copy`), breaker limit 1 and 2, and time in four stretches: under 60 seconds, under 30 minutes, over 30 minutes, and at least 30 more. A pass says nothing beyond these.

## Left out

- Whether a rule decides rightly: message text, red lines, disclosure rules, money, group rosters, the reviewer's judgement. The model asks only whether they are asked again at the claim. A closed matter, a revoked rule or a lowered dial is refused at the same place as live sending being off, and is not modelled separately.
- A message the source has and Core has not stored. `confirmHead` asks the source before the claim; one that arrives after that question cannot be seen.
- Timer follow-ups. They do not discard a waiting reply, so a reply and a follow-up can both go in one conversation, up to the breaker's limit. The promise above does not forbid it.
- A draft that replaces another (`replaces`), channels that are not a source, and `mark_sent` and `abandon`.
- The breaker's cooldown: in the model a locked conversation stays locked until the owner acts.
- Two reviews of one draft at once are modelled and break no rule, but each is an agent call. Nothing marks a draft as under review, so a review longer than 15 seconds gets a second beside it.
