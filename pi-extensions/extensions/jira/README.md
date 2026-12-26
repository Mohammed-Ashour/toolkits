# Jira

Browse Jira Cloud issues in Pi using your signed-in Atlassian CLI (`acli`).

## Setup

1. From the repository root, run `./setup install jira`. It installs Atlassian `acli` through Homebrew first (`./setup install acli` on its own also works).
2. Sign in with `acli jira auth login` and check `acli jira auth status`. The installer never signs in for you.
3. Run `/reload` in Pi, then `/jira` or `Ctrl+Shift+J`.

The extension targets Pi's TUI on macOS; opening an issue in the browser uses macOS `open`.

## Controls

- `/jira`: your open assigned tickets; `/jira all`: up to 100 recently updated visible issues; `/jira sprint`: your open assigned tickets in active sprints.
- `/jira KEY-123`: issue details. `/jira pin KEY-123`: pin an open assigned issue. `/jira unpin`: hide the widget for this session. Without a pin, the widget follows a matching Git branch key.
- `/`: filter loaded issues; `g`: search Jira by key, exact `#label` or summary word prefixes.
- `a` / `s`: switch All Jira / Sprint; `v`: list or board; `r`: refresh; Enter: details; `c`: recent comments; Esc: back or close.
- Wide list views show a side-by-side issue preview. Tab switches focus between the list and preview; ↑/↓ scrolls the focused preview. Narrow windows and board views keep the existing layout.
- `o`: open in the browser. `t`: enter a destination status and confirm the change. The extension rechecks the site and issue and reads back the result. Check Jira before retrying an uncertain result.
- `w`: prepare an editable plan, review, progress update, PR description or stand-up prompt. Nothing is sent automatically.

Assigned issues refresh every five minutes, with backoff after failures. An open dashboard is a snapshot; press `r` to refresh it.

## Privacy

No account settings, site names, credentials or real issue fixtures are bundled. The extension discovers the site through `acli jira auth status` and uses `currentUser()` for assigned issues. Authentication stays with `acli`; the extension writes no token or ticket cache.

Issue titles, assignees, labels, descriptions and comments appear in the terminal. Draft prompts include ticket data: review them before submitting to your model. Pi may retain submitted text in session history. No extension-specific tests are bundled.
