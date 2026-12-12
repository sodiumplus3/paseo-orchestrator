# Paseo Orchestrator

English | [日本語](README.ja.md)

> Unofficial. Not affiliated with the makers of Paseo.

A small always-on process that keeps [Paseo](https://paseo.sh) agents working unattended. It contains no LLM. Paseo
runs the sessions; the Orchestrator makes sure the right ones exist, on the right model, and brings them back when a
usage limit, a crash or a lost connection stops them.

It knows nothing about your domain. Research direction, prompts and knowledge stay in your project.

![Who does what: you, the Paseo daemon, the Orchestrator and your project repository](docs/img/architecture.en.svg)

## What it does

- **Applies the model you configured, and checks it.** Provider, model, reasoning effort and permission mode are set
  at launch and compared with what Paseo reports before every turn. A session that drifted is replaced.
- **Lives with usage limits.** Candidates are tried in order. A model whose quota window is full is skipped; when every
  candidate is exhausted the job waits and resumes by itself when a window resets.
- **Recovers.** Crashed turns are retried with backoff. A launch or message whose reply was lost is looked up in Paseo
  before anything is sent again, so work is not started twice.
- **Answers permission requests by policy**, so an unattended agent does not sit waiting for a person.
- **Runs delegated work.** The main agent asks for a role and a task; the Orchestrator launches the session, applies
  the same policy and tells the main agent when it is done.
- **Stays out of the way.** A healthy running turn is never interrupted or re-prompted. People talk to the main agent
  directly; that does not pause anything. Only `pause` and `stop` do.

## Quick start

Requires Node.js 22.18 or later and the `paseo` CLI on `PATH`.

```sh
git clone git@github.com:sodiumplus3/paseo-orchestrator.git && cd paseo-orchestrator
npm ci --ignore-scripts
npm run check && npm test

alias orch='node /path/to/paseo-orchestrator/src/cli.ts'   # reads ./config.yaml; use --config for another file
orch validate     # checks the config against the daemon's real models, efforts and modes
orch start        # starts the background process (use `serve` under launchd/systemd)
orch status
```

Add a project by pointing the common config at the project's own file:

```yaml
# config.yaml (common)
reconcileSeconds: 30

providers:                 # default mode per provider
  claude:      { mode: auto }
  codex:       { mode: auto-review }

defaults:
  thinking: high
  idleSeconds: 300
  permissions: { default: deny }
  models:
    - claude/claude-opus-5-5
    - codex/gpt-6.2-sol

projects:
  myproject: ../myproject/orchestrator/config.yaml
```

```yaml
# myproject/orchestrator/config.yaml
root: ..                   # the project's working directory, relative to this file
enabled: true
entrypoint: coordinator    # the main agent
cadence: continuous        # continuous | once | periodic
maxWorkers: 3

agents:
  coordinator:
    prompt: prompts/coordinator.md      # relative to this file
    checkpoint: wiki/checkpoint.md      # relative to root; {job} expands to the job id
    models:                             # fallback order, top to bottom
      - claude/claude-fable-5-2
      - claude/claude-opus-5-5
      - codex/gpt-6.2-sol
  reviewer:
    prompt: prompts/reviewer.md
    checkpoint: wiki/jobs/{job}.md
```

Role names are yours. Nothing about "coordinator", "worker" or "reviewer" is built in.

## Commands

| Command | Effect |
| --- | --- |
| `start [--project ID]` / `serve` | Start the background process. With `--project`, also set that project to running |
| `pause` / `resume [--project ID]` | Let the current turn finish, then send nothing more / start again |
| `stop [--project ID]` | Interrupt the current turn and keep the project stopped |
| `status [--project ID]` | Desired and observed state, jobs, session ids, the model in use |
| `logs` | Recent Orchestrator log |
| `validate` | Check the config and print the effective settings per agent |
| `reload` | Re-read config and prompts (the result appears under `reload` in `status`) |
| `shutdown` | Stop the background process. Sessions keep running; `stop` first if they should not |
| `delegate --project ID --role ROLE --key KEY --task-file PATH` | Called by the main agent. The parent is `PASEO_AGENT_ID` or `--parent` |
| `trigger --project ID --key KEY [--task-file PATH]` | One run of a `once` or `periodic` project. The same key returns the same job |
| `retry --project ID --job ID` | Release a job that reached its retry limit |
| `notify --project ID` | Queue a notification read as JSON (`key`, `severity`, `text`) from stdin |

State and logs live next to the config file in `.runtime/<config file name>/`.

## How it works

Every `reconcileSeconds` the Orchestrator walks through each job and acts only where the desired state and the state
Paseo reports differ.

![The five steps of one reconcile tick](docs/img/reconcile.en.svg)

### Usage limits

![Timeline of one job falling back across three model candidates and returning](docs/img/fallback.en.svg)

- Before a turn, usage reports from `paseo usage` decide which candidates are available. A model is skipped while any
  of its quota windows is at or above `quotaLimitPct`. A missing, stale or ambiguous report counts as "unknown" and
  the model waits while a refresh is requested.
- When a limit error appears in the middle of a turn, the models that share that quota are set aside for
  `retrySeconds` and the next candidate takes over in a new session.
- When no candidate is available the job waits. Nothing is sent until one comes back.
- A job running on a fallback returns to a higher candidate at a turn boundary once that candidate has quota again
  and `switchBackSeconds` has passed, so a short recovery does not churn the conversation.

### Handoff between sessions

A replacement session receives the role prompt, the id of the previous session, the checkpoint path and the delegated
task. Conversation history is not copied. Whatever the next session needs must be in the project's checkpoint or wiki,
so tell your agents to write there as they go.

### Recovery and duplicate prevention

- Every launch carries a label and every message a marker. After a restart the Orchestrator finds its sessions in
  Paseo by those before deciding anything.
- A launch or message without a reply is not repeated until Paseo shows that it did not happen.
- A failed turn is retried with exponential backoff up to `maxAttempts`, then the job stops and a notification is sent.
- A second Orchestrator on the same state directory refuses to start (an exclusive SQLite lock).

### Delegation and naming

`delegate` is idempotent by key and limited by `maxWorkers`. When the delegated turn finishes, the parent session gets
a one-line message with the path of the result. Sessions and their Paseo workspaces are named `role: first line of the
task` (the main agent is `project role`); a session replaced during a switch is archived with its workspace.

## Configuration reference

Settings inherit **common `defaults` → project `policy` → agent `policy`**. A missing key inherits; an array replaces
the inherited array as a whole. Unknown keys, and models, efforts or modes the daemon does not have, are errors. Nothing
is silently replaced by a default.

**Models.** An entry is `provider/model`, or a mapping when it needs its own settings:

```yaml
models:
  - claude/claude-opus-5-5
  - { model: codex/gpt-6.2-sol, thinking: medium, mode: full-access, quotaWindows: [five_hour, weekly] }
```

Order is priority. `thinking` and `mode` come from the entry, else `providers.<id>`, else the policy. The quota windows
checked default to the provider's usual ones (`five_hour` and `weekly`; model-specific windows such as
`weekly_model_fable` are added where they exist). `quotaWindows: []` disables the quota check for that entry.

| Key | Default | Meaning |
| --- | --- | --- |
| `reconcileSeconds` | 30 | Interval between reconcile ticks |
| `quotaMaxAgeSeconds` | 900 | A usage report older than this is "unknown" |
| `providers.<id>.mode` / `.thinking` / `.quotaSource` | – | Per-provider defaults; projects may override |
| `thinking`, `mode` | – | Policy-level fallback for model entries |
| `idleSeconds` | 90 | `continuous`: quiet time after a turn before "continue" is sent |
| `retrySeconds` | 900 | Backoff base after a failed turn; pause for a model after a limit error |
| `switchBackSeconds` | 0 | Minimum time on a healthy fallback before returning to a higher candidate |
| `maxAttempts` | 3 | Consecutive failed turns before the job stops |
| `stallSeconds` | 0 | Interrupt a running turn with no update for this long (0 = never) |
| `quotaLimitPct` | 100 | Skip a model while a quota window is at or above this percentage |
| `permissions.default` | `deny` | `deny` refuses an unexpected request at once; `wait` leaves it for a person and notifies |
| `maxWorkers` | 4 | Delegated jobs running at once (project) |
| `heartbeat` | – | `{cron, timezone}` with `periodic`: Paseo's heartbeat wakes the session |
| `notifications` | off | `{enabled, minimum, destinations: [{argv: [...]}]}`, common or per project |

**Cadence.** `continuous` keeps the main agent going: after each turn and `idleSeconds` of quiet it is asked to
continue. A finished delegated job is reported to the main agent at once, so `idleSeconds` only sets how often an
agent with nothing in flight is woken; every such wake-up costs a turn. `periodic` with `heartbeat` hands the schedule
to Paseo and sends nothing itself. `periodic` without a heartbeat and `once` run when `trigger` is called.

**Permissions.** Pick a mode that does not ask (`auto` on Claude, `auto-review` or `full-access` on Codex) and keep
`permissions.default: deny` as the backstop: a request that appears anyway is refused, and the agent carries on.

**Notifications.** A destination is a command; the notification arrives as JSON on its stdin. Delivery is queued,
de-duplicated by key and retried. Severity: `info` for what was handled automatically (limit hit, model switch,
retried turn), `warning` when a person may want to look, `critical` when a job is stuck until someone acts. With
`minimum: warning` you hear from it only when it needs you.

## Running it as a service

macOS, `~/Library/LaunchAgents/com.paseo-orchestrator.plist`:

```xml
<plist version="1.0"><dict>
  <key>Label</key><string>com.paseo-orchestrator</string>
  <key>ProgramArguments</key><array>
    <string>/path/to/node</string><string>/path/to/paseo-orchestrator/src/cli.ts</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/path/with/paseo:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
```

Because the service restarts, `shutdown` doubles as "restart and load new code".

## What has been verified

Against a real daemon (Paseo 0.20.3, macOS), December 2026:

- Launch with the exact provider, model, effort and mode on Claude and Codex, and comparison with `paseo inspect`
- Candidate selection by quota, the switch to another provider, archiving the old session and the handoff
- A real limit hit in the middle of a turn (Codex), followed by the switch
- All candidates exhausted, waiting, and automatic resume when a window reset
- Return to the preferred model after a fallback
- `continuous` re-prompting, no message while paused, `resume`, `stop`, `shutdown`
- Restart after `kill -9`: the same sessions adopted, nothing launched twice
- Adoption of a launch whose reply was lost
- Idempotent `delegate`, the completion message to the parent, automatic denial of a permission request
- Delivery of a notification through a command destination

Only with the test adapter:

- Recognition of Claude's and Antigravity's limit error text
- `periodic` with a Paseo heartbeat, `trigger`, `stallSeconds`, `retry`

## Known limits

- **A delegated job is one turn.** If a worker ends its turn while something it started is still running in the
  background, the job is recorded as complete. Have workers finish their work inside the turn.
- **Automatic approval is not possible.** `paseo permit ls` does not return the content of a request, so the policy
  can only deny or wait. What an agent may do is decided by its mode.
- **Limit errors are recognised by their text.** If a provider changes the wording, the turn is treated as an ordinary
  failure and retried with backoff.
- **No pacing.** The Orchestrator uses quota as fast as the agents do. Lower `maxWorkers` or `quotaLimitPct`, or raise
  `idleSeconds`, if a weekly allowance has to last.
- A Claude session whose permission request was denied was once seen changing its mode from `default` to `auto`. The
  check before the next turn replaces such a session.
- Every `paseo run` creates a Paseo workspace.
- Changing the endpoint, a project's `root`, `cadence`, `entrypoint` or `heartbeat` is not applied by `reload`. Stop
  and use a fresh state directory.
- Task text is stored in the state database for recovery. Do not put secrets in it.

## Diagrams

The images are generated: `node docs/build-diagrams.ts` writes `docs/img/*.svg` in English and Japanese.
