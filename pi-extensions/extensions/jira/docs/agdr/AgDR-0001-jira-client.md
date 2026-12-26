# Use the existing Atlassian CLI

## Context
Pi needs assigned tickets and user-approved status changes. The installed `acli` is already signed in.

## Options Considered
| Option | Benefit | Cost |
|---|---|---|
| Native Pi overlay and acli | Reuses login and theme | No transition discovery in workitem view |
| Native overlay and REST | Can list transitions | Requires separate authorized API access |
| Web dashboard | More layout options | Another process and browser UI |

## Decision
Use Pi and acli because neither requires a new service or credential.

## Consequences
Enter a destination by name. Use Jira in the browser for transition forms. Do not retry uncertain writes.

## Artifacts
`index.ts`, `client.ts`, `dashboard.ts`
