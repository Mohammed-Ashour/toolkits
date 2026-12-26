# Pi Jira Architecture

## Purpose
Browse open assigned Jira tickets and confirm individual status changes inside Pi.

## Scope and Assumptions
As of 2026-12-26 this global extension targets the local Pi TUI, macOS and an authenticated Jira Cloud `acli` profile. No token or ticket cache is written by the extension.

## System Overview
Pi loads `index.ts`. Interactive sessions fetch assigned tickets on startup and every five minutes, with backoff on failure. Each session polls independently. An open overlay shows a snapshot; press `r` to refresh.

## Architecture Diagram
```mermaid
flowchart LR
  Pi --> index.ts
  index.ts --> dashboard.ts
  index.ts --> client.ts --> acli --> Jira
  index.ts --> Git
```

## Runtime Entry Points
Run `/reload`, then `/jira` or Ctrl+Shift+J. Press `a` to toggle All Jira or open `/jira all`. This view requests the 100 most recently updated visible tickets, including completed and unassigned issues. It does not replace the personal footer or background cache. Press `g` for an exact key or summary word prefixes across Jira (up to 100 results); submit a blank query to return to recent tickets.

Press `/` to fuzzy-match the loaded tickets by key, summary, status, assignee and labels. Type `#` to show labeled tickets or `#geo` to fuzzy-match labels only. In `g` search, `#geo` looks up the exact label across Jira. Lists and boards abbreviate long label sets; open details to see all labels. Pi's `fuzzyFilter` ranks results as you type. Use ↑/↓ and Enter to keep the selection, then Enter to open it. Esc restores the previous filter. Apply an empty filter to restore grouped or board view. Use `/jira sprint`, `/jira KEY-123`, `/jira pin KEY-123`, `/jira unpin` or `/jira refresh`. Pinning overrides Git branch detection. Unpin hides the widget for the session.

## Architectural Layers
`index.ts` owns lifecycle, cache, pin and prompts. `dashboard.ts` keeps one overlay open for tab switches, searches, refreshes, details and comments. It requests data through callbacks in `index.ts` and redraws after success or failure. Sprint and All Jira each retain their latest result for this dashboard session. Press `r` to bypass the cache. Status changes invalidate both caches. `client.ts` runs CLI commands and converts Jira fields into tickets.

## External Integrations
`acli jira auth status` identifies the configured site. Git supplies branch names; macOS `open` launches the ticket URL.

## Core Data Flow (Current)
Search → group by Jira status → select ticket → fetch details. Press `t` and type a destination. After confirmation the extension rechecks the issue and site, sends one transition and reads the ticket back. Check Jira before retrying an uncertain result. Press `o` for forms and permitted destinations.

## Module Ownership Boundaries
Press `c` for the 20 most recent comments, newest first. Comments stay in the overlay. Press `w` to choose a plan, review, update, PR description or stand-up prompt. `draft.ts` fills an empty editor; review the Jira content before submitting it to your model. Stand-ups include only the keys, titles and statuses of active issues matching the current filter. Other prompts include the selected ticket description.

The renderer never runs CLI commands. The client does not initiate prompts. No model tool is registered.

## Architecture Change Protocol
Keep explicit confirmation and read-back for every write. No extension-specific tests are bundled. From the repository root, run `./scripts/check-repo.sh` and `./setup install jira --dry-run` to check catalog consistency and installation planning. These checks do not verify live Jira reads or writes.

## Future Clarifications
The installed CLI does not list permitted transitions. A picker needs a Jira connection that exposes them.
