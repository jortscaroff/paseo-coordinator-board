# Optional LLM Gateway tools

These Node.js 24 examples run separately from Coordinator Board. Installing the plugin leaves your models, credentials and routing unchanged.

## Pick a starting point

[Balanced](presets/balanced.json) uses Sonnet Medium for coordination and Opus Medium for bounded implementation. [Fast coding](presets/fast-coding.json) uses Opus Medium and Astra High for those roles. Treat both as example candidate lists. Check each model, effort and tool mode against your provider catalog first.

In Settings, use the **M** list for the board coordinator. Use **A** through **D** for worker grades in the chosen project configuration. Each array is ordered by preference. A later choice may be selected before dispatch if an earlier one is ineligible. After dispatch, check the receipt before retrying with the same request key. Switching worker configurations leaves the current coordinator unchanged.

## Run the optional provider wrapper

The Board requires the Codex adapter's **Full Access** mode to be available and confirmed for this Gateway coordinator. The optional wrapper filters model tools separately. Review the permissions and the provider's data handling before selecting this route. Only install it on a host where you intend to allow this mode.

Use an existing Codex provider named `llmgateway` configured for the Responses API, and enable the Board's Paseo MCP tools. Provide `LLMGATEWAY_API_KEY` through the launch environment. In the provider launcher, wrap the Codex app-server invocation and preserve its remaining arguments. From this directory, the command starts with

```sh
node llmgateway-model-policy.mjs codex app-server
```

The wrapper starts an authenticated loopback proxy. It sends model requests to LLM Gateway and gives the child process a temporary proxy token. Use it only for sessions whose prompts and tool results may go to that service. The sample policy excludes GPT-6.2 Sol and GPT-6.2 Astra on this Gateway provider and excludes Together AI for DeepSeek. Native Codex routes are separate.

The coordinator receives a restricted set of Board tools, dispatch and review guidance, and a check on returned tool calls. These checks supplement Paseo's own permissions. For Board operations folders under `PASEO_HOME` (default `~/.paseo`) with the matching charter, the wrapper requests native compaction at 128,000 tokens unless a limit is already configured. Worker sessions keep their existing context settings.

## Coordinate reviews

The optional [startup example](coordinator-start.example.md) contains portable review and dispatch rules. If your host already has a `coordinator-start.md` file, review the example and merge only the rules you want. Use the Board plugin data directory. A fresh replacement skips the opening message. Dispatch still uses current host instructions from the assignment plan.

## Check availability

With the same key and an existing Paseo configuration, run

```sh
node llmgateway-availability.mjs --force
```

The checker reads the local provider catalog and Board scope, fetches Gateway model metadata and lists counts of affected choices. It checks the active named profile in preference to legacy project overrides. The detailed report is cached locally for 15 minutes in `provider-homes/llmgateway/availability.json` under `PASEO_HOME`. Keep that file private. The command leaves your config and running sessions alone.

## Test offline

Run `node --test *.test.mjs` from this directory. Tests use fixtures and a loopback server with a stub upstream. No credentials are needed.
