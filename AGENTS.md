# Snazzy Automation — Agent Workflow Guide

Repository: `gitccino/snazzy-automation` (default branch: `main`)  
Linear Team: **Snazzy (`SNA`)**

This file defines the shared working conventions for all agents and models working in this repository.

---

## 1. Environments & Safety Rules

- **Staging Worker:** `https://snazzy-automation-staging.clicky-worker.workers.dev`
  - Deploy: `npm run deploy:staging`
  - Health check: `GET /health`
  - D1 migrations (staging): `npm run db:migrate:staging`
- **Production Worker:** `https://snazzy-automation-production.snazzybrandnamedev.workers.dev`
  - **Never** deploy to production (`npm run deploy:production`) or run production migrations (`npm run db:migrate:production`) unless the user explicitly asks in the current turn.
- **Verification commands:**
  - Typecheck: `npm run typecheck`
  - Targeted tests: `npx vitest run <test-file>`
  - Full check: `npm run check` (`typecheck` + `test`)

---

## 2. Branch & Worktree Hygiene

- **One issue = one branch:** Branch off the latest `origin/main`, using the Linear issue's `gitBranchName` when available.
- **Parallel threads:** When running multiple coding threads at the same time in T3 Code, use an isolated **worktree** per thread.
- **Never hijack another issue's branch:** Check `git branch --show-current` and `git status` before editing or committing. Do not switch branches on a shared checkout while another task is active, and do not add unrelated commits to an open PR's branch.

---

## 3. Linear Issue Lifecycle (`SNA`)

Standard status progression:

`New` → `Shaping` → `Todo` → `In Progress` → `In Review` → `Reviewed` → `Ready to deploy` → `Deployed`

### Creating or Shaping Issues
- Use the `issue-template` skill (`~/.agents/skills/issue-template/SKILL.md`).
- Keep the standard sections where applicable: opening summary, `## Acceptance checks`, `## Implementation workflow`, `## Verification notes`, and `## Original request` / `## Original report`.
- Keep unresolved product decisions explicitly listed rather than silently guessing.

### Implementing & Verifying Code Changes
1. Read the Linear issue (`get_issue`) before starting.
2. Implement on a clean branch off `origin/main` and run `npm run typecheck` plus targeted tests (and `npm test` when relevant).
3. For LINE bot / Cloudflare Worker changes:
   - Deploy to **staging** (`npm run deploy:staging`) and verify `/health`.
   - Give the user a short, concrete checklist to test on the **LINE Staging** group (include Worker version ID and commit SHA).
   - Wait for the user's staging confirmation before opening the PR / moving to review (unless the user explicitly asks to skip staging).

### Opening a PR & Updating Linear
1. Push the branch and open a PR targeting `main` with `SNA-XX` in the title or body.
2. **Important — Override GitHub–Linear auto-status:** Linear's GitHub integration automatically moves the linked issue to `In Progress` when a PR is opened. **Always explicitly check and set the Linear issue status to `In Review`** after opening the PR.
   - Completed investigation / operational issues with no PR also move to **`In Review`** when ready for user review.
3. Follow the `update-issue` skill (`~/.agents/skills/update-issue/SKILL.md`):
   - Tick verified `[x]` checkboxes in `Acceptance checks` and `Implementation workflow`.
   - Record `Verification notes` (commit SHA, staging Worker version ID if deployed, tests run, staging test result, and PR link).
   - Read the issue back to verify the edit, then post **one** concise summary comment on the issue.

### Merging to `main`
- Only merge a PR when the user explicitly asks.
- After merging into `main`, move the Linear issue to **`Ready to deploy`** — **not** `Deployed` (until production deployment is actually performed).

---

## 4. Shared Skills & Trackers

- Shared cross-provider skills live in `~/.agents/skills/` (symlinked to Codex, Claude Code, and Antigravity), including `issue-template` and `update-issue`.
- For Linear edits, use `linear` read tools (`get_issue`, `list_issue_statuses`) and `linear-write` tools (`create_issue`, `update_issue`, `add_comment`) as available.
