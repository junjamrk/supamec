# Replies waiting for a matter or a send

A reply may leave automatically only while its prerequisites, conversation and deadline still allow it. A pending answer takes priority over a reminder on the same conversation head. Once either reaches the provider, losing a receipt cannot authorize a second automatic post.

The owner could otherwise tell a colleague that unfinished work is done, lose an answer across a restart, or send a second message while the first is already in the conversation.

## Run

```sh
node formal/held-replies/check.mjs
npm run core:test -- core/test/{task-release-lane,matters-drive,matter-obligations,outbound-send-order,outbound-sending,recovery-receipts,local-im}.test.ts
```

The checker uses the pinned TLC and Java from [tools.sh](../tools.sh). Its four normal runs must hold. Each `broken-*` run removes one guard and must fail the named rule. Run selected cases by name, for example `node formal/held-replies/check.mjs joined broken-pointer`. For pstack `/statechart`, give it `HeldReplies.tla`, `view.mjs` and the file printed by `node formal/held-replies/check.mjs --cfg receipt`. That run fits the chart budget. For the larger runs read the report and any counterexample paths.

[OutboundSend](../outbound-send/README.md) checks the undo window, reviewer, claim and breaker. This model follows one direct answer through the earlier task waits and the later channel checks. Its second intent is a timer on the same conversation. It separates the claim from the first irreversible provider call.

## Where the steps happen

| Model | Production step |
|---|---|
| `ParentChanges`, `ConflictChanges` | `core/personal/matters.ts` applies a source update or a closure. `core/storage/task-lines.ts` changes a wait or conflict. A source can reopen without waking the reader in that transaction. |
| `CloseTarget` | `resolveMatter` and `cancelAttachedToMatter` in `core/personal/matters.ts` close the target, cancel scheduled timers, skip queued entries and withdraw unsent drafts together. A submitted intent stays claimed. |
| `ReadStarts`, `ReadParent`, `ReadTarget` | `taskPermit` in `core/reading/task-gate.ts` samples a proof, awaits each predecessor and the target, then checks the proof again. The parent step represents the last required predecessor read. |
| `DraftSaved`, `PointerSaved` | `core/reading/detail.ts` awaits the agent and publication. `core/sessions/inbound.ts` saves through the gate. Linking the reading item is a later write. The model combines linking with finishing the stage. A restart before finishing can rediscover the saved draft without creating a second one. |
| `Withdraw`, `Release`, `Retire` | `cancelBlocked` discards one stale intent and restores its reading item under the same savepoint. `resumeTasks` rechecks blocked items, clears a finished wait or retires a closed target. Called on progress, edits and the 15-second tick through `core/derive/chat-worker.ts`. |
| `TimerDue`, `ReminderSaved` | A `TimerService` follow-up becomes due. The reader publishes a reminder through `handleInbound` with its own key and the same conversation head. |
| `ChangeConversation` | The computer sleeps past 30 minutes, a message is stored, or the owner restricts automatic delivery. `lowered` covers the session level, disabling initiative and a stricter contact or action policy on non-source channels. `restored` models a session change that still moved `autonomy_at`. |
| `Claim` | `sessionAllowed` and `competingReply` in `core/sessions/authority.ts` run inside `OutboundStore.claimSubmission`. A refused automatic attempt is returned to the owner. |
| `Post` | `submitAuto` passes `deliveryBlock` to `dispatchSubmitted`. The router, `SourceDelivery` and the connector check `canWrite` after their waits. `autoWriteBlock` rechecks live authority without charging the breaker twice. Only an explicit pre-post refusal returns the row to review. A closed target retires it. |
| `ReadBack`, `Crash`, `Restart` | The writer can confirm or lose its answer. A stop drops in-memory work, preserves the row and cannot retract a provider call. Startup opens the same database. |
| `Lookup`, `ReceiptAppears` | `recoverOnStartupFlow`, a repeat approval or `askOpenSends` can settle an abandoned claim through `askOutcome` and `settleOpenSend`. A subsequent eligible sweep can find a later receipt. No lookup writes to a channel. |
| `Notice`, `InReview` | `readingNotices` reports a prerequisite wait. `unconfirmedSends` shows an unresolved chat message to its owner. |

## What the counterexamples protect

| Rule | Removed guard and harm | Real replay |
|---|---|---|
| `TicketRequiresClosure`, `OnlyClaimReady` | `snapshot`, `claim`. The ledger is open at both ends of two reads but closes briefly in between. Two absent proofs cannot authorize a send. A valid proof can also go stale before the claim. | `task-release-lane`, `matters-drive` |
| `NoLostReply`, `CanRehold` | `pointer`, `withdraw`. A draft is durable, Core stops before linking it, the restarted reader finishes, then the source reopens. Requiring a pointer loses the question. Missing the sweep leaves an unusable draft. | `task-release-lane` with and without a pointer |
| `HoldVisible`, `CanRelease`, `Progress` | `notice`, `release`, `progress`. A long wait must be explained. Once the prerequisite and conflict both clear, the question must be read again. The temporal check also catches waiting forever after the last closure. | `task-release-lane` with a three-day gap and a conflict |
| `ClosedStopsWork`, `NoStaleProof` | `cleanup`, `closed`, `reopen`. Closing the target retires its timer and draft. A closure or reopening while the account is checked must stop the post. | `matter-obligations`, `outbound-send-order`, `task-release-lane` |
| `NoLateSend`, `NoOldHead`, `NoOldLevel` | `late`, `newer`, `lowered`, `restored`. The writer resumes after sleep, a new message or a settings change. A successful claim is insufficient to post. | `outbound-send-order` with paused checks and actual Slack, Telegram and office connector code, plus `local-im` |
| `AnswerFirst`, `OneCopy` | `priority`, `serial`, `retry`. A pending answer beats a reminder. A timer already claimed blocks a second automatic answer. Losing a receipt leaves the decision to the owner. | `outbound-send-order` runs two keys in both orders |
| `LiveWriterOwnsClaim`, `OriginalChannel`, `CanRecover`, `UnknownVisible` | `active`, `route`, `allRoutes`, `later`, `chatNotice`. A second approval must leave an active writer alone. After restart a non-source receipt may only appear on the original route, after the first lookup. | `outbound-sending`, `recovery-receipts`, `outbound-send-order` |

## Bounds and assumptions

- `hold` has a target, one predecessor that can close, reopen and close again, and one conflict that can appear and clear. `race` has a direct answer, a reminder, one unchanged head and one change of context, including an optional level restoration. `joined` combines the latter with a predecessor that starts closed, reopens and closes again. Each can close the target.
- `receipt` tries a source writer, an automatic connector and a manual connector, with a lost answer before or after the irreversible boundary and a later visible receipt. Every run permits one crash and restart. An unanswered lookup can be retried with backoff. Identical misses are stuttering steps.
- Safety uses every bounded order. Progress assumes the service keeps getting turns, pending calls return or the process restarts, and the inputs eventually settle. An open prerequisite may leave a visible wait indefinitely. The progress rule allows a draft awaiting its owner or a visible unconfirmed outcome.
- A single Core owns the database. Writers must honor the final callback before crossing the provider boundary. The model counts a provider call as delivery and assumes it does not duplicate a request internally. It does not control a remote request already in flight, another device, or a third-party writer that ignores the callback. Receipt truth, provider outages and wall-clock accuracy are external assumptions.
- The notice check is for a live, unanswered conversation within the seven-day receipt review window. The model excludes manual resends, a later answer on a new head, the meaning of a task relation, the agent's wording and UI layout. Tests use local fixtures and no real accounts.
