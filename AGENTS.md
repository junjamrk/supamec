# Working in this repository

SupaMec is a local-first personal agent: a Node 24 TypeScript Core (`core/`, `packs/`), a SwiftUI Mac client (`clients/supamec-mac`) and a web client (`clients/supamec-web`). The owner talks to one chief agent, which runs on the owner's own coding agents over ACP.

## Product rules

- **Answers come from the owner's agents over ACP.** Test Mec, helpers and workflows with the [stand-in agent](core/test/acp-stub-agent.mjs). Core manages connections, permissions and budgets. Keep model execution in the selected agent.
- **Meaning is judged by an agent, with a quoted line as evidence.** Code keeps facts and format checks (a secret's shape, an amount, `@all`). A word list or regular expression that concludes what a text means is a defect.
- **Memory uses no embeddings, no similarity scores and no downloaded or small local models.**
- **Keys live in the keychain or the vault.** Nothing is written into the owner's agent folders (`~/.claude`, `~/.codex`).
- **Core sends every external write.** An app asks; Core checks, sends once and records the outcome. An outcome nobody can confirm is shown to the owner, never retried on a guess.
- **When in doubt, the owner is told and nothing is sent or spent.**
- **One live path per job.** Replacing a path means removing the old one in the same change.
- **The repository is public.** Commits, tests and documents carry no machine paths, account names or service names of whoever runs it.

## Verifying a change

Three layers, each for what it is good at.

1. **Tests: only the necessary ones.** A test earns its place when it protects something an owner would notice breaking, or an invariant that is costly to break (sending as the owner, privacy, sandbox, keys, money, data across restart and upgrade), through the production path, and when it has been seen to fail with its rule broken. A fix is proven by the one case that reproduces it. Tests that restate the implementation, assert strings or structure, or depend on a short fixed wait are removed, not repaired.
2. **Models: where the order of events decides.** Five parts are modelled in TLA+ under `formal/`, each with a replay test that drives the real code through the model's steps and a verify skill that says which files it covers:

   | Part | Model | Verify skill |
   |---|---|---|
   | Sending as the owner | `formal/outbound-send` | `.claude/skills/verify-outbound-send` |
   | Held replies and delivery recovery | `formal/held-replies` | `.claude/skills/verify-held-replies` |
   | App actions and money | `formal/app-actions` | `.claude/skills/verify-app-actions` |
   | Work handed to assistants | `formal/handed-out-work` | `.claude/skills/verify-handed-out-work` |
   | Reading a message | `formal/message-reading` | `.claude/skills/verify-message-reading` |

   Before and after changing a file a skill's coverage record names, follow that skill. A new part whose risk is ordering, retries or crash recovery gets a model made the same way, not a pile of example tests. When the code breaks a model's rule, the finding is reported and fixed in the code; the rule is not weakened.
3. **The real machine: the owner's.** Screens, real accounts and real agents are verified by the owner from a document of flows, each as "do this, see this" (`docs/VERIFICATION.md`). A change the owner can see adds its flows there, quoting labels exactly. Agents do not launch the app, drive its windows or connect real accounts.

Green tests are not acceptance. `bash scripts/acceptance/accept-default.sh` starts Core on the default layout in a temporary home and drives the features; run it before calling a change to start-up, paths, apps or sources done.

## Commands that are not obvious

- `npm run core:test -- <files>` runs tests in a temporary home with the network off. Plain `node --test` on a test that starts Core writes into the real home.
- `npm run typecheck` also checks the import boundaries, the API contract and the string resources.
- `node formal/<part>/check.mjs` runs a model; `formal/tools.sh` fetches its pinned tools into `~/.cache/supamec-formal` on first use.
- Mac client: `npm run app:test` (it selects the SDK; plain `swift build` can fail without that).
- After adding a `CoreAPI` call in Swift or changing a `*.contract.ts`: `npm run api:contract`. After changing `clients/supamec-web/public/i18n.js`: `npm run session:resources`.
