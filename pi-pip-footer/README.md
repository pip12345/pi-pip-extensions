# pi-pip-footer

Pip footer for pi. This is the renamed successor to `pi-token-counter`: it keeps the live token counter / working-indicator replacement above the editor, then adds a custom below-editor footer with context, model/thinking, quota usage, and future pip plugin footer lines.

## Shows

- live token burn while the assistant streams, above the input box
- settled token totals as `↓` fresh input (uncached input plus cache writes), `↑` output, and `↻`/`c` reused cached input (cache reads), with optional latest cache hit rate, e.g. `↻:28k/75%`, plus short-lived deltas above the input box
- latest completed-reply duration and token speed beside the token/cache counts when `pi-stats` is loaded, retained while the next reply runs
- context usage bar in the lower footer, e.g. `gpt-5/high   ctx ━━━━━━━── 184k/272k   ~/proj   main*`
- model and thinking level as `{model}/{thinking}`
- Codex, Anthropic/Claude, or Copilot quota windows with reset times, e.g. `codex        5h ━━━━━━━── 74% ↻ 1h22m   7d ━━━────── 31% ↻ 4d`; if quota fetch fails, shows `usage offline`
- optional project/CWD and git branch
- additional lines registered by other pip plugins via `pip-common`'s footer line registry

Token totals include Pi's persisted background usage, including cache warming. Warming does not replace the displayed cache hit rate of the latest ordinary request.

Automatic quota detection covers the listed subscription providers. For `claude-agent` models, the footer shows the plan limits that Claude Code itself reports to `pi-claude-agent`, so it never reads Claude Code's credentials. Those limits appear after Claude Code first reports them (at startup in the interactive UI, or with the first reply) and are hidden once they are 30 minutes old.

Quota endpoint access using the new `/login openai` token has not been verified, so it is not mapped to the Codex quota adapter.

Quota state is isolated by provider, account credential, and effective base URL. Switching models clears old quota immediately, and disabled/headless sessions start no footer timers or quota requests.

## Settings

Configure in `/pip-settings` under **Pip Footer**:

- Enabled
- Quota provider: `auto`, `codex`, `anthropic`, `copilot`, `off`. Auto checks exact supported providers using Pi subscription OAuth, and shows Claude Code's reported limits for `claude-agent`; standard API-key models do not trigger subscription endpoints.
- Context bar
- Model
- Above-editor token counter
- Cache icon: `↻`, `c`, `▣`, `◫`, or `□`
- Cache hit rate
- Plugin lines
- Git
- CWD: `off`, `project`, `path`
