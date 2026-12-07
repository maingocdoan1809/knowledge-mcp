---
name: knowledge-capture
description: "Recall project milestone knowledge at session start (Progressive Disclosure) and capture breakthroughs at session end using knowledge-mcp."
---
# Milestone Knowledge Recall & Capture

Use `knowledge-mcp` to preserve and recall **high-signal, breakthrough knowledge** across sessions — never routine chatter.

## 1. Session Start (Progressive Disclosure)
- On clients with native `SessionStart` hooks (Claude Code, Antigravity), top Critical/High items for the current project are injected automatically.
- On clients without native hooks (Codex, Copilot), call `get_project_briefing(project="<workspace_folder_name>")` once at the start of a substantive task.
- Only call `get_knowledge_detail(id)` if a listed item is directly relevant to the current task.

## 2. What Counts as Milestone Knowledge (Quality Gate)
**DO evaluate & capture:**
- **Architecture / Decision:** Significant design choices, trade-offs, schema or API contracts.
- **Root-Cause Bugfix:** Non-obvious bugs, race conditions, environment traps, and their exact fix.
- **Reusable Pattern / Workflow:** Proven patterns, build/deploy recipes, or tool configurations.
- **Domain Invariant:** Critical business rules or constraints discovered during work.

**DO NOT capture:**
- Routine edits, formatting, typo fixes, or straightforward Q&A.
- Temporary debugging steps or unverified guesses.

## 3. Session-End Evaluation Protocol
When wrapping up a substantive task or session where a genuine breakthrough occurred:
1. Call `evaluate_session_knowledge` with `candidate_title`, `candidate_summary`, `candidate_category`, `candidate_importance`, and `reasoning`.
2. Follow the returned `action`:
   - `skip`: Do nothing and do not interrupt the user.
   - `ask_user`: Ask the user in 1 concise sentence whether to save this knowledge. Call `save_knowledge` (with `project`) only if they confirm.
   - `auto_save`: Call `save_knowledge` immediately (with `project` and `related_ids` if relevant) and briefly inform the user.
