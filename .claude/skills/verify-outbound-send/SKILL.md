---
name: verify-outbound-send
description: "Recheck that messages sent in the owner's name go out at most once, only while everything that permitted them still holds, and are otherwise handed back. Use before and after changing the send path: the outbound gate, claim, undo timer, sweep, reviewer call, breaker, router, startup recovery, expiry, session permits, or the reader that drafts replies (core/outbound, core/sessions, core/policy/gate.ts, core/bootstrap)."
---

# Verify sending as the owner

`formal/outbound-send/OutboundSend.tla` models the order of events between an agent writing a reply and the source sending it. TLC tries every order within its bounds. `core/test/outbound-send-order.test.ts` drives the real code through the same steps. Read `formal/outbound-send/README.md` first: the promise, the rules in plain words, the table from model step to function, the bounds, the repaired findings and what each source can answer after a restart.

## Does your change touch it?

Last confirmed against the code at commit **`d29152ba`**. List what moved since then, including your uncommitted work.

```sh
git diff d29152ba -- \
  core/outbound/{gate,gate-auto-send,gate-send,settings,intents,intent-policy,undo,router,breaker,reviewer}.ts \
  core/sessions/{inbound,authority,delivery,reply-context,cards,state}.ts \
  core/policy/gate.ts core/connectors/source-delivery.ts \
  packs/{slack,telegram}/connector.ts packs/office-sources/session.ts packs/local-im/index.ts \
  core/bootstrap/{connectors,runtime,timers-and-routines,execute-automation}.ts
```

Only these functions are covered. A change elsewhere in those files has no effect on the model.

| File | Covered |
|---|---|
| `core/outbound/gate-auto-send.ts` | `tryExecuteAutoUndoFlow`, `submitAuto`, `atomicFinalGuard`, `autoPolicyBlock`, `autoWriteBlock`, `autoRefusal`, `executeAutoSendFlow`, `recheckAutoUndoFlow` |
| `core/outbound/gate-send.ts` | `runApproveAndSubmitFlow`, `manualGuard`, `recoverOnStartupFlow`, `sessionPermits`, `boundMatterBlockReason`, `dispatchSubmitted`, `dispatchClaimed`, `settleOpenSend`, `askOutcome`, `recordOutcome` |
| `core/outbound/gate.ts` | `executeAutoSend`, `tryExecuteAutoUndo`, `approveAndSubmit`, `rejectDraft`, `startUndoTimers`, `sweepAutoUndo`, `askOpenSends`, `holdFailed`, `resendUnknown`, `setStop` |
| `core/outbound/intents.ts` | `claimSubmission`, `markApproved`, `markSubmitted`, `markOutcome`, `downgradeToAsk`, `setStopped`, `markRejectedExplicit`, `discardDraft`, `resubmitUnknown`, `eraseBySourceRefs` |
| `core/outbound/` others | `undoStatusOf`, `pendingSessionSend`, `awaitsAutoSend`, `expiresUnattended`, `creationSnapshot`, `askOutcome`, `settleOpenSend`, `dispatchSubmitted`, `dispatchClaimed`, `recordOutcome`, router `dispatch`, `reconcile` and `sentRecord`, breaker `canAutoSend`, `recordAutoSend`, `recordHumanIntervention` |
| `core/sessions/` | `handleInbound`, `sessionAllowed`, `settingsAllow`, `currentReply`, `pendingCards`, `SessionPreferences.apply` |
| the rest | `expireUnattendedIntents`, `SourceDelivery` `write` and `reconcile`, `reconcile` with a `SentRecord` in `packs/slack/connector.ts`, `packs/telegram/connector.ts`, `packs/office-sources/session.ts` and `packs/local-im/index.ts`, `reviewInChat`, and the order in which bootstrap recovers sends, registers sources and starts timers |

Also look for new code that writes `personal_outbound_intents` or calls a source writer: `rg "personal_outbound_intents|\.write\(" core --glob '!core/test/**'`. A new writer is a new step.

## Run it

For changes to a task, timer, session permit, channel preflight or receipt lookup, also follow [verify-held-replies](../verify-held-replies/SKILL.md). It checks what can change while the channel waits and when an unwritten claim may return to review.

```sh
npm run core:test -- core/test/outbound-send-order.test.ts
node formal/outbound-send/check.mjs
```

The first drives the real code, and is what notices a guard you removed by accident. The second checks the model, and is what notices a bad order you have not thought of. **The model does not read the code.** If you changed a covered function and only ran `check.mjs`, you have checked the old code.

## If your change alters a covered step

Do this before you trust a pass:

1. Find the step in the README's table and compare it with your code, `await` by `await`. A new `await` splits a step in two. A check that moved, went away or appeared changes a guard. A new place that starts, claims, ends or hides a draft is a new action.
2. A guard you removed on purpose: name it in `Break` in `OutboundSend.cfg` (the names are the `Has("...")` in the spec) and run `check.mjs code`. If a rule breaks, that is what the guard was for. If no name fits exactly what you removed, wrap that condition in its own `Has("...")` first.
3. Otherwise edit the spec from the code, not from the result you want. Then run `check.mjs`.
4. Confirm the changed part can still fail: take its guard out with a `broken-*` check in `check.mjs`.

## Reading a result

Read every counterexample with the pstack `/statechart` skill. `node formal/outbound-send/check.mjs --cfg <check>` prints the path of the config to give it, and `formal/outbound-send/view.mjs` holds the plain-language labels. Keep its output outside the repository.

- **`UNEXPECTED`, a rule breaks.** Follow the path through the functions in the README's table. If the code cannot take one of the steps, the model is wrong: fix the model. If it can, replay it as a test beside the others, one step per action. If the replay shows it, it is a bug in the code. Do not weaken the rule.
- **`UNEXPECTED`, a `broken-*` holds.** The guard it takes out no longer matters, or the rule has lost the ability to fail. Find out which before you change anything.
- **A `finding-*` test fails.** A defect that was repaired is back. The README names the repair and its commit.
- **A new defect you cannot repair now.** Add its replay with node's `expectFailure` and the message it fails with, and a check in `check.mjs` that names the broken rule in `fails`, so that both report themselves once it is repaired.

A new source that can send as the owner has to answer `reconcile` with a `SentRecord`, or say `unknown`. It throws when it could not be read. The last describe block of the test restarts Slack, Telegram and the office sources that way; add yours there. The local gateways are not in it.

## When you are done

If a rule has to change because the promise changed on purpose, cite the decision in the README. Move the commit above forward only after you have compared every covered change up to that commit with the model. `/maintain-formal-verification-skill` brings the model back in line after changes that skipped this skill.
