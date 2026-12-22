# Optional LLM Gateway tools

These Node.js 24 examples run separately from Coordinator Board. Installing the plugin leaves your models, credentials and routing unchanged.

## Pick a starting point

[Balanced](presets/balanced.json) uses Sonnet Medium for coordination and Opus Medium for bounded implementation. [Fast coding](presets/fast-coding.json) uses Opus Medium and Astra High for those roles. Treat both as example candidate lists. Check each model, effort and tool mode against your provider catalog first.

In Settings, use the **M** list for the board coordinator. Use **A** through **D** for worker grades in the chosen project configuration. Each array is ordered by preference. A later choice may be selected before dispatch if an earlier one is ineligible. After dispatch, check the receipt before retrying with the same request key. Switching worker configurations leaves the current coordinator unchanged.

## Run the optional provider wrapper

The Board requires the Codex adapter's **Full Access** mode to be available and confirmed for this Gateway coordinator. The optional wrapper filters model tools separately. Review the permissions and the provider's data handling before selecting this route. Only install it on a host where you intend to allow this mode.

Use an existing Codex provider named `llmgateway` configured for the Responses API, and enable the Board's Paseo MCP tools. Provide `LLMGATEWAY_API_KEY` through the launch environment. Keep `billing.mjs` beside the wrapper and its other local modules, even when billing is disabled. In the provider launcher, wrap the Codex app-server invocation and preserve its remaining arguments. From this directory, the command starts with

```sh
node llmgateway-model-policy.mjs codex app-server
```

The wrapper starts an authenticated loopback proxy. It sends model requests to LLM Gateway and gives the child process a temporary proxy token. Use it only for sessions whose prompts and tool results may go to that service. The sample policy excludes GPT-6.2 Sol and GPT-6.2 Astra on this Gateway provider and excludes Together AI for DeepSeek. Native Codex routes are separate.

The coordinator receives a restricted set of Board tools, dispatch and review guidance, and a check on returned tool calls. These checks supplement Paseo's own permissions. For Board operations folders under `PASEO_HOME` (default `~/.paseo`) with the matching charter, the wrapper requests native compaction at 128,000 tokens unless a limit is already configured. Worker sessions keep their existing context settings.

## Coordinate reviews

The optional [startup example](coordinator-start.example.md) contains portable review and dispatch rules. If your host already has a `coordinator-start.md` file, review the example and merge only the rules you want. Use the Board plugin data directory. A fresh replacement skips the opening message. Dispatch still uses current host instructions from the assignment plan.

## Measure billed usage

The adapter writes a private `paseo-usage.jsonl` under `CODEX_HOME` when that directory is configured. Set `PASEO_GATEWAY_BILLING=0` in the launcher environment before starting the adapter to disable recording. To summarize a ledger, run

```sh
node billing.mjs "$CODEX_HOME/paseo-usage.jsonl"
```

The [Gateway usage fields](https://docs.llmgateway.io/features/cost-breakdown) supply USD and cache counts. The summary groups upstream attempts by role, model and effort. It reports missing costs separately and preserves explicit zeros. Large or interrupted replies may have no usable billing record. The first tool-free summary after a restart may have an unknown role. Gaps refer to the preceding recorded response for the same session in the current process.

The ledger stores timestamps, durations, the requested route, opaque session and turn labels, response status and usage. It omits message bodies, credentials and raw session IDs. Keep the ledger private and rotate it locally as needed. It covers new requests through this wrapper, including retries and compactions. Native providers have separate accounting.

## Wait for queued checks

For a long authorized local check, register `wait_for_board_event` with a `workspace-job` target before giving the ticket to one worker. Use the returned paths as literal arguments from `job.cwd` in the configured build environment. For example, a Gradle worker with the queue on PATH can run

```sh
node "$runner" "$ticket" --detach -- gradle-queue :app:test
node "$runner" "$other_ticket" --detach --worktree "$linked_checkout" -- gradle-queue :app:test
```

Each invocation needs a distinct ticket. The second form checks an absolute Git worktree registered to the same repository. Keep local queue wrappers and task restrictions. Record the command and intended revision. A successful launch returns `started`, `log` and `evidence`. End the worker turn. The Board sends a sourced result to the coordinator after the command exits. A cancelled watch or elapsed deadline does not stop a running command. Inspect the original ticket before considering any retry.

On receipt, the worker checks the exit, log and evidence file. Gradle evidence includes snapshots of HEAD and the working tree before and after, a command digest and declared totals from freshly modified standard JUnit XML reports. Report totals are unverified candidates. Another check could have written reports while this job waited for the queue. Match each expected task to its actual execution in the log. Check the expected modules, cases, task results and artifacts. A missing digest, changed tree, reused report or partial scan requires separate verification. The worker keeps the original full log locally. The Board removes sidecars when it retires the ticket.

## Check availability

With the same key and an existing Paseo configuration, run

```sh
node llmgateway-availability.mjs --force
```

The checker reads the local provider catalog and Board scope, fetches Gateway model metadata and lists counts of affected choices. It checks the active named profile in preference to legacy project overrides. The detailed report is cached locally for 15 minutes in `provider-homes/llmgateway/availability.json` under `PASEO_HOME`. Keep that file private. The command leaves your config and running sessions alone.

## Test offline

Run `node --test *.test.mjs` from this directory. Tests use fixtures and a loopback server with a stub upstream. No credentials are needed.
