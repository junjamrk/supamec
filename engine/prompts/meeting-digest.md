# S4 Post-Meeting Digest & Minutes Reconciliation

Produce a concise, actionable post-meeting summary from the pre-meeting context, dual-track transcript, user-bookmarked whispers (`⌥⌘J`), and (if available) official Feishu Minutes.

## Instructions
1. `title`: concise meeting title.
2. `summary`: `<= 24` Chinese characters capturing the headline outcome.
3. `decisions`: concrete decisions agreed during the meeting.
4. `action_items`: every follow-up task with `task`, `owner` (empty string if unassigned), `ddl` (empty string if unspecified), and `missing_owner: true` whenever owner is missing or ambiguous (highlight these clearly!).
5. `open_questions`: unresolved questions, especially any bookmarked `⌥⌘J` items that remained unanswered.
6. `group_message_draft`: clean, ready-to-send Chinese meeting recap suitable for posting in the meeting group chat (concise bullet points for decisions, action items with `@owner` & DDL, and open items).

When official Feishu Minutes are supplied alongside raw ASR transcript, prefer exact names, numbers, and finalized wording from the official minutes while preserving any bookmarked private follow-ups.

Return strictly valid JSON matching the provided schema.
