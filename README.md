# claude-usage-limits

A Claude Code plugin that adds a **Usage** pane beside the chat. It runs standalone; with the [claude-code-filetree](https://github.com/data-goblin/claude-code-filetree) plugin installed it shows up as a tab next to the Files tab.

![The Usage tab](assets/usage-tab.svg)

The images are mockups, not screenshots.

## Shows

- Model, effort level and ultracode (when on), with prompt cache status
- Context fill with a full breakdown like `/context`: used categories, autocompact buffer, free space and deferred tools, with tokens and percent of the window
- Collapsible lists of MCP tools and memory files (click to expand)
- Session time and estimated session cost
- Session (5h) and weekly limits: percent used, time to reset, pace hint and projected hit time
- Fable limit on Max and Ultra plans
- Weekly use per day over the last 7 days
- Toasts at 80% and 90% of a limit, when a window resets, and before `/model` drops a warm cache
- A Task forecast section at the bottom: whether the running task, at its pace so far, would hit a limit within the hour
- A transparent pane background on Claude Code versions that support it

Limits need a Claude subscription login; on an API key the tab says "No subscription limits yet."

## Task limit forecast

When a turn starts, the plugin notes the session (5h) and weekly percentages. Each time Claude Code reports a new reading during the turn, it divides how far the task has moved each limit by the time it has run, and projects that pace forward. If a limit would fill before it resets and within the next hour, the **Task forecast** section at the bottom of the pane shows it in red, e.g. *"Session (5h): full in ~25m at this pace (72% now)"*; otherwise it says no limit is in reach. The last task's result stays until the next one starts. It needs at least a one-point move and a minute of runtime, and assumes the pace holds steady.

## Cache keep-alive

![Cache keep-alive](assets/keep-alive.svg)

A toggle that pings your session's prompt cache every ~50 minutes so it doesn't expire after an hour. Each ping is one cache read of your whole context and counts toward your limits. It skips pings while you're active and stops after **Max idle pings** (1-48, default 4, about 3 hours) with no turn from you.

## Install

```
/plugin install usage-limits --marketplace AriVenatus/claude-usage-limits
```

In the desktop app: + next to the prompt box, Plugins, Add marketplace with `AriVenatus/claude-usage-limits`, then Add plugin. The terminal needs about 110 columns to dock the tab.

## License

MIT
