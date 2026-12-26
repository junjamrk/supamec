# Sending as the owner

**Promise.** A message goes out in the owner's name at most once per draft, and only while everything that permitted it still holds at the moment of the claim. A draft that cannot be sent is handed to the owner, not lost.

**Harm.** Someone receives a message the owner took back, a second copy, or an answer to a question that has moved on. It cannot be recalled. Or a reply the owner thinks is handled never leaves and nobody says so.

The risk is the order of events: a minute of undo window, a review of up to 30 seconds and several source calls lie between writing a draft and sending it, and Core can stop anywhere in between. `OutboundSend.tla` is a TLA+ model of that flow. TLC, its checker, tries every order within the bounds below.

## Run

```sh
node formal/outbound-send/check.mjs          # every check, about two minutes
node formal/outbound-send/check.mjs code     # the code as it is, about 20 seconds
npm run core:test -- core/test/outbound-send-order.test.ts   # the same steps on the real code
```

The first run downloads the pinned checker and a Java runtime into a per-user cache (`formal/tools.sh`, honours `HTTPS_PROXY`). The tests need Node 24.15 or later.

`check.mjs` exits 0 when every check ends as it should. There are two kinds:

- `code`, `posts`, `breaker`, `no-crash`, `resend`, `all-kinds`: the code as it is, within different bounds. Every rule holds.
- `broken-*`: one guard taken out. Each rule is shown failing here, so a pass means something.

`OutboundSend.cfg` holds the bounds and the rules; the other configs are derived from it.

## The rules

| Rule | In plain words |
|---|---|
| `SentAtMostOnce` | The source is called at most once for one stored draft, across restarts. |
| `NotAfterCancel`, `NotAfterStop` | Nothing is claimed after the owner cancelled it or stopped all sending, even if sending was resumed. |
| `NotAfterLevelChange` | Nothing goes by itself after the conversation was lowered or muted, even if that was undone. |
| `NotWhileObserving` | Nothing is claimed while live sending is off. |
| `NotAfterNewerMessage` | A reply is not claimed once a newer message is stored. |
| `NotInsideUndoWindow` | A reply with an undo window is not claimed within its 60 seconds. |
| `OnlyWithReview` | What goes by itself was approved by the reviewer in exactly that wording, and no review had refused it before. |
| `SendsInARowLimited` | Automatic sends in a row stay within the breaker's limit. |
| `NoSendLeftOpen` | After a restart no claimed draft stays open. |
| `NotAfterThirtyMinutes` | Nothing goes by itself more than 30 minutes after it was written. |
| `DraftHasAKeeper` | Every pending draft is with the owner, or being worked on, or the timer or the sweep will take it. |
| `OneReviewAtATime` | A draft is with one reviewer at a time. |
| `NotExpiredUnseen` | A draft the product took on and gave back never expires by the clock. |
| `UnknownGetsAsked` | When the outcome of a send is unknown, the source has answered about it or the sweep will ask. |
| `SecondCopyOnlyAfterAsking` | A second copy is delivered only after the source was asked about the first and did not show it. |
| `AskedDraftCanBeSent` | A reply on the owner's list can be sent while nothing about the conversation has changed. |

Two rules were restated with the repairs. `NotExpiredUnseen` used to ask only that some time had passed after a draft was handed back, which a sleeping Mac satisfies without the owner seeing anything. `UnknownGetsAsked` replaces "the source is asked before an outcome is recorded as unknown": a source can stay disconnected for days, and the owner has to be told before that.

The authority rules here judge the claim. A cancel after the claim is too late by design. [HeldReplies](../held-replies/README.md) checks the later deadline, level, conversation head and matter checks at the provider boundary, and the earlier wait for a prerequisite.

## Findings, all repaired

Each is replayed on the real code in `core/test/outbound-send-order.test.ts`, and each repair has a `broken-*` check that takes it out again.

| Finding | What went wrong | Repair | Check | Commit |
|---|---|---|---|---|
| `silent-restart` | A silent reply in review when Core stopped was never sent and never listed. | The sweep hands over a silent draft no run is working on. | `broken-silent-restart` | `32865b9c` |
| `silent-error` | The same when a check threw. | `executeAutoSend` hands the draft back, and the sweep takes what that misses. | `broken-silent-error` | `32865b9c` |
| `late` | The age was asked once, so a Mac that slept in the middle of the checks sent hours late. | The age is part of `autoPolicyBlock`, which the claim asks again. Silent replies have the limit too. | `broken-late`, `broken-late-silent` | `8af684c5` |
| `handback` | A draft handed back after 30 minutes was gone at the next expiry pass. | `expiresUnattended` leaves it for the owner or for a newer message. | `broken-handback` | `da7a5a91` |
| `never-asked` | After a crash during a send the outcome became unknown and nobody asked the source. | `askOpenSends` asks once the source is connected, with what the claim stored. | `broken-ask` | `75f21094`, `59f6881e` |
| `second-copy` | Resending a scheduled post that had arrived delivered it twice. | `resendUnknown` asks first, and refuses while the source cannot be asked. | `broken-ask-first` | `75f21094` |
| `resend` | A resent reply could never be approved. | The new draft keeps its `sourceReply`. | `broken-link` | `d7d15344` |

Two reviews of one draft at once broke no rule but cost an agent call each. `undoRuns` stops that (`broken-one-run`, `32865b9c`).

### What a source can answer after a restart

The claim stores the recipient, the words and the time before the source is called. That record is what a source is given.

| Source | How it recognises the message | What it cannot tell |
|---|---|---|
| Slack | The client id, derived from the stored key. If history leaves that out, a single post without any client id and with the exact words. | Whether Slack returns the id for a post made through its API was not checked on a real workspace. |
| Telegram | The owner's own message with the exact words since the claim. Telegram returns no id of ours. | An identical message the owner typed in that hour counts as this one. |
| DingTalk, Feishu | The same, through the conversation history. | The same. |
| Local WeChat and WeCom | The gateway or the desktop journal keeps a receipt under the stored key. | A desktop receipt shows only while the message is the latest in the open conversation. |

No answer ever says "it did not arrive". A message a source does not show stays unknown, and the owner decides. The search covers one hour from the claim.

## What is modelled

One step of the model is one stretch of code without an `await`, or one commit where a crash can fall in between. Core is one process with synchronous SQL, so nothing else runs inside such a stretch.

| Step | Code |
|---|---|
| `ReaderStarts`, `ReaderSaves` | `core/sessions/inbound.ts` `handleInbound`; `core/outbound/gate.ts` `executeAutoSend`; `gate.ts` `buildAndSaveDraftFlow`. A draft `handleInbound` takes back right after saving it, because what it was written from changed, is denied and never sends. The reader may then write another, which is a new row and a new slot here |
| `PostSaved` | `core/bootstrap/execute-automation.ts` `reviewInChat` |
| `ClockStarts` | `gate.ts` `startUndoTimers`, `sweepAutoUndo`, `tryExecuteAutoUndo` (one run per draft); the sweep's 15 seconds in `core/bootstrap/timers-and-routines.ts` |
| `OrphanHandedBack` | `gate.ts` `sweepAutoUndo`, `silentRuns`; `undo.ts` `awaitsAutoSend` |
| `ClockChecks` | `gate-auto-send.ts` `tryExecuteAutoUndoFlow`, after its permit |
| `ChecksDone`, `CheckThrows` | `gate-auto-send.ts` `submitAuto`, up to the review; `gate.ts` `holdFailed`, `executeAutoSend` |
| `ReviewerApproves`, `ReviewerRefuses` | `submitAuto`, the call to `reviewBeforeAutoSend` and its verdict |
| `RechecksDone` | `submitAuto`, between the review and the claim |
| `Claim` | `intents.ts` `claimSubmission`, with `atomicFinalGuard` in `gate-auto-send.ts` or `manualGuard` in `gate-send.ts` |
| `CountAndCall` | `breaker.ts` `recordAutoSend`, `recordHumanIntervention`; `gate-send.ts` `dispatchSubmitted`, same tick |
| `PreflightDeclined` | `dispatchClaimed` returns a submitted row through `downgradeToAsk` only if the writer explicitly declined before posting. The reserved call is released, the breaker remains charged. `broken-unwritten` lets an attempted send return to approval and be called again. |
| `SourceAnswers`, `RecordOutcome` | `core/connectors/source-delivery.ts` `write`; `gate-send.ts` `recordOutcome`; `intents.ts` `markOutcome` |
| `HandBack` | `gate-auto-send.ts` `autoRefusal`; `intents.ts` `downgradeToAsk` |
| `OwnerCancels` | `gate.ts` `rejectDraft`; `intents.ts` `markRejectedExplicit`. Disconnecting a source ends its unclaimed drafts the same way, by removing them in one transaction: `intents.ts` `eraseBySourceRefs` |
| `OwnerSetsLevel` | `core/sessions/state.ts` `SessionPreferences.apply` (level and mute both move `autonomy_at`) |
| `OwnerStops`, `OwnerResumes`, `OwnerObserves` | `intents.ts` `setStopped`; `gate.ts` `setRuntimeMode` |
| `OwnerApproves` | `gate-send.ts` `runApproveAndSubmitFlow`; `gate.ts` `approveAndSubmit` |
| `OwnerResends` | `gate.ts` `resendUnknown`; `gate-send.ts` `askOutcome`; `intents.ts` `resubmitUnknown` |
| `SourceAsked` | `gate.ts` `askOpenSends`, `gate-send.ts` `askOutcome` and `settleOpenSend`, `router.ts` `reconcile` and `sentRecord`, `source-delivery.ts` `reconcile`, `intents.ts` `markOutcome`. An unanswered retry leaves the same model state. |
| `Expires` | `core/policy/gate.ts` `expireUnattendedIntents`; `undo.ts` `expiresUnattended` |
| `Restart` | `gate-send.ts` `recoverOnStartupFlow`; `router.ts` `reconcile`; its place in `core/bootstrap/connectors.ts` |
| `PolicyBlocks` | `gate-auto-send.ts` `autoPolicyBlock` |
| `AutoPermit`, `OwnerPermit` | `core/sessions/authority.ts` `sessionAllowed`; `reply-context.ts` `currentReply` |

`TimePasses` lets any amount of time go by at any await, because a deadline compares wall-clock time while a promise survives the Mac's sleep.

## Bounds

One conversation, two drafts, one newer message, two runs of the send flow at once, one crash and restart, two owner actions (up to four, with two crashes, in `resend`), breaker limit 1 and 2, and time in four stretches: under 60 seconds, under 30 minutes, over 30 minutes, and at least 30 more. A pass says nothing beyond these.

## Left out

- Whether a rule decides rightly: message text, red lines, disclosure rules, money, group rosters, the reviewer's judgement. The model asks only whether they are asked again at the claim. A closed matter, a revoked rule or a lowered dial is refused at the same place as live sending being off, and is not modelled separately.
- A message the source has and Core has not stored. `confirmHead` asks the source before the claim; one that arrives after that question cannot be seen.
- Timer follow-ups. `HeldReplies` compares the answer and the timer on the same head and checks the direct answer takes priority.
- A draft that replaces another (`replaces`). It is how the owner's edit reaches Core: the words of a stored draft never change, the new words are a new draft with its own key, and its claim closes the old one. Channels that are not a source, and `mark_sent` and `abandon`.
- The breaker's cooldown: in the model a locked conversation stays locked until the owner acts.
- The reason for a preflight refusal. Any automatic call may be refused before posting here. `HeldReplies` checks when the connector must stop, including sleep during its network checks.
- Whether a source's answer is right, and the seven days after which the sweep stops asking and the notice goes. Resending asks at any age.
- A database error while recording an outcome. The sweep reads abandoned claims on all routes as after a restart. `HeldReplies` checks recovery for both source and non-source channels.
