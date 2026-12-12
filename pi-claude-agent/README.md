# pi-claude-agent

A separate `claude-agent` model provider that runs the real Claude Code executable through Anthropic's Agent SDK. Pi still runs tools, permission checks, Secrets Guard, subagents, and compaction. The existing `anthropic` provider is unchanged.

## Requirements

- Pi `1.5.2` or newer and Node.js `22.19` or newer.
- Claude Code `2.1.248` or newer, installed and signed in on the **same machine as Pi**. In a container, a host-only installation is not sufficient.
- This package's npm dependencies. Pi installs these for managed git/npm packages. For a local checkout of the aggregate repository, run `npm ci --ignore-scripts` at its root.

The extension uses `claude` from `PATH`. Set `PI_CLAUDE_PATH` before starting Pi to select another executable. It never falls back to the SDK's bundled executable.

## Connect

Sign in outside Pi:

```bash
claude auth login
```

Restart Pi or run `/reload`, then:

```text
/model
```

Choose a model under `claude-agent`. `/claude-agent status` shows setup instructions. Pi's normal model-catalog refresh discovers models, context windows, and effort levels from Claude Code. Models stay hidden when Claude Code is missing or reports no configured authentication, even if a catalog was cached previously. Authentication is checked through `claude auth status` when Pi resolves the provider, not through a background polling loop. The extension does not read saved credentials or add a subscription OAuth flow to Pi's `/login`.

**Subscription permission:** OpenCode's integration author reports Anthropic approval for OpenCode. That does not establish approval for Pi. Anthropic's [SDK policy](https://platform.claude.com/docs/en/agent-sdk/overview) requires prior approval for third-party products offering Claude subscription login or rate limits. Use an authorized authentication method. This extension makes no claim of Anthropic approval.

## Behavior and limits

- Claude receives Claude Code's base prompt plus Pi's current instructions, without Pi's opening identity line. Claude Code's own tools, project settings, hooks, skills, memory, and automatic compaction are disabled.
- Pi executes every offered tool normally. Claude's MCP handlers wait for Pi's results, including blocked calls and errors. Claude cannot silently fall back to its built-in tools.
- Each Pi session keeps one Claude Code process, and Claude Code saves its session to disk. Claude keeps its own context (thinking, tool calls, prompt cache) across chat and tool steps, model switches, cancelled or failed replies, five minutes idle, `/reload`, restarts, and changed prompts, tools, or effort. The last four restart the process and resume the saved session.
- After an undo, retry, or tree navigation, Claude continues from a copy of its saved session that ends at the last reply both histories share. The copy never ends inside a tool call. When no such point exists or the copy cannot be verified, and after compaction, the conversation is rebuilt from Pi's transcript as one message, without replaying old tools. Rebuilding consumes more tokens than resuming.
- Saved sessions live in Claude Code's projects folder. A small record per Pi session in `~/.pi/agent/pip/claude-agent/sessions` links the two. The extension deletes a saved session once a newer copy replaces it, and deletes sessions and records unused for 30 days. It never deletes Claude sessions it did not create. Compaction summaries and other one-off requests save nothing. A Claude config folder set only through Pi's provider environment, not Pi's own environment, is not resumed.
- When you resume a session that used a claude-agent model, Pi sometimes checks the model before Claude Code's login has been confirmed. It then warns "Could not restore model" and picks another model. The extension checks the login again and switches back, with a "Restored" notice. It does nothing when you pass `--model`.
- Claude supports text and image input and image tool results. Pi's available thinking levels follow the capabilities reported by Claude Code. Models that require thinking do not advertise an off setting.
- Cost uses Anthropic's API prices for every first-party login, as Pi's built-in `anthropic` provider does. On a subscription this is an API-equivalent estimate, not a charge. Cloud backends (Bedrock, Vertex, Foundry), custom base URLs, and unknown model prices show zero, which means **no estimate**, not free usage. Open `/model` after changing the Claude Code login to update the catalog and cost estimates. Live billing is authoritative.
- Claude Code owns HTTP requests and its own retries. Pi's normal outer retry policy still applies to failed provider steps. A retried step continues from Claude's session before the failed input, so Claude does not see that input twice.
- HTTP response/header observation is unavailable. `provider_stream_event` exposes SDK events. `before_provider_request` observes a logical SDK request, not Anthropic's private HTTP payload. Replacing that request or injecting a custom `fetch` is rejected. Use transcript hooks or CLI environment settings instead.
- Requests are labeled with Claude Code's client entrypoint `pi`, replacing the SDK default `sdk-ts` and any value inherited from a parent shell. Claude Code's silent non-streaming and refusal fallbacks are disabled.
- Shell connection settings such as `ANTHROPIC_BASE_URL` remain available to Claude Code. An explicit Pi model endpoint, API key, or custom request header is passed to the CLI, rather than used to make HTTP calls in Pi.
- Plan limits come from Claude Code itself: the rate-limit events it sends during replies, and one usage request when an interactive session starts on (or switches to) a `claude-agent` model. They are published on Pi's event bus for `pi-pip-footer` and listed by `/claude-agent status`. No Pi code reads Claude Code's credentials. The usage request uses an Agent SDK method that Anthropic marks unstable, so its failure only means the limits appear after the first reply.
- Claude Code-specific teams, auto mode, and memory are not exposed.

The bridge design is adapted from OpenCode's MIT-licensed Claude Agent provider. See `THIRD_PARTY_NOTICES`.
