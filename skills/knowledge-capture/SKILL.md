---
name: knowledge-capture
description: "Evaluate and capture milestone knowledge (architectural decisions, root-cause bugfixes, reusable patterns) at the end of a session using knowledge-mcp."
---
# Milestone Knowledge Capture

Use `knowledge-mcp` to preserve **high-signal, breakthrough knowledge** across sessions — never routine chatter.

## 1. What Counts as Milestone Knowledge (Quality Gate)
**DO evaluate & capture:**
- **Architecture / Decision:** Significant design choices, trade-offs, schema or API contracts.
- **Root-Cause Bugfix:** Non-obvious bugs, race conditions, environment traps, and their exact fix.
- **Reusable Pattern / Workflow:** Proven patterns, build/deploy recipes, or tool configurations.
- **Domain Invariant:** Critical business rules or constraints discovered during work.

**DO NOT capture:**
- Routine edits, formatting, typo fixes, or straightforward Q&A.
- Temporary debugging steps or unverified guesses.

## 2. Session-End Evaluation Protocol
When wrapping up a substantive task or session where a genuine breakthrough occurred:
1. Call `evaluate_session_knowledge` with:
   - `candidate_title`: concise title
   - `candidate_summary`: 1-2 sentence takeaway
   - `candidate_category`: `architecture` | `decision` | `bugfix` | `pattern` | `workflow` | `domain` | `tooling`
   - `candidate_importance`: `critical` | `high` | `medium` | `low`
   - `reasoning`: why this is a milestone
2. Follow the returned `action`:
   - `skip`: Do nothing and do not interrupt the user.
   - `ask_user`: Ask the user in 1 concise sentence whether to save this knowledge (mentioning title, category, importance). Call `save_knowledge` only if they confirm.
   - `auto_save`: Call `save_knowledge` immediately (linking `existing_related_nodes` if relevant) and briefly inform the user.

If no breakthrough occurred in the session, do nothing.
