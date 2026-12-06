import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Breakdown, Cat, Item, Limit, Usage } from '../types'

const PANE = 'usage-limits'
const usage = atom({ plugin: 'usage-limits', key: 'usage' } as const, { limits: [], ctxWindow: 0 } as Usage, {
  shape: 'usage-4',
})
const keepWarm = atom({ plugin: 'usage-limits', key: 'keepWarm' } as const, false)
const maxPings = atom({ plugin: 'usage-limits', key: 'maxPings' } as const, 4)
const open = atom({ plugin: 'usage-limits', key: 'open' } as const, '')
const pings = atom({ plugin: 'usage-limits', key: 'pings' } as const, 0)
const WINDOWS: Record<string, { name: string; ms: number }> = {
  five_hour: { name: 'Session (5h)', ms: 5 * 3600e3 },
  seven_day: { name: 'Weekly', ms: 7 * 86400e3 },
}

// A model-scoped weekly limit (Fable) has kind `scoped:<model>`.
const win = (kind: string) =>
  WINDOWS[kind] ?? (kind.startsWith('scoped:') ? { name: `${kind.slice(7)} limit`, ms: WINDOWS.seven_day!.ms } : undefined)

const dur = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60000))
  return m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : `${Math.floor(m / 60)}h ${m % 60}m`
}
const color = (p: number) => (p >= 90 ? 'red' : p >= 70 ? 'yellow' : 'green')
const bar = (p: number) => {
  const n = Math.round(Math.min(100, p) / 10)
  return '█'.repeat(n) + '░'.repeat(10 - n)
}

// Pace compares use so far with the share of the window elapsed; the projection
// assumes the burn rate so far holds (shortcut: linear, ignores bursts and idle time).
const pace = (percent: number, resetsAt: string | undefined, windowMs: number) => {
  if (!resetsAt) return {}
  const left = Date.parse(resetsAt) - Date.now()
  const elapsed = windowMs - left
  if (elapsed < windowMs * 0.02 || percent <= 0) return { left }
  const ratio = percent / ((elapsed / windowMs) * 100)
  const toFull = ((100 - percent) / percent) * elapsed
  return {
    left,
    hint: ratio > 1.1 ? 'ahead of pace' : ratio < 0.9 ? 'under pace' : 'on pace',
    hit: toFull < left ? `hits 100% in ${dur(toFull)}` : 'safe until reset',
    isHot: toFull < left,
  }
}

// Header: model and effort as the last main-loop request carried them (turn.step),
// seeded from settings; ultracode from the engine's own reminders and /effort.
const ULTRA = '#d0b4ff' // the engine's own ultracode purple
// Theme keys, so the colours follow the person's Claude Code theme (light, dark, ...).
const MODEL_COLOR: Record<string, string> = { Opus: 'claude', Sonnet: 'ide', Haiku: 'success', Fable: 'warning', Mythos: 'error' }
// Effort as a heat scale, cool to hot.
const EFFORT_COLOR: Record<string, string> = { low: 'success', medium: 'ide', high: 'warning', xhigh: 'error', max: 'bashBorder' }
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'auto']
const head: { model?: string; effort?: string | number; isUltraSession: boolean; isUltraTurn: boolean } = {
  isUltraSession: false,
  isUltraTurn: false,
}
// claude-opus-5-5 -> Opus 5.5, claude-haiku-4-5-20251001 -> Haiku 4.5, opus[1m] -> Opus
const modelName = (id: string) => {
  const [fam = id, ...ver] = id.replace(/^claude-/, '').replace(/\[.*$/, '').replace(/-\d{8}$/, '').split('-')
  return fam.charAt(0).toUpperCase() + fam.slice(1) + (ver.length ? ` ${ver.join('.')}` : '')
}

async function readHead($: any) {
  const model = await $.session.model()
  const s = await $.settings.read()
  head.model = model
  head.effort = s.modelSettings?.[model]?.effortLevel ?? s.effortLevel
  if (s.ultracode === true) head.isUltraSession = true
  $.ui.invalidate('ui.render')
}

// Model-scoped weekly limits (Fable on Max and Ultra) are not in the status line's
// rateLimits, so they come from the same endpoint /usage reads, at most once a minute.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
let scoped: Limit[] = []
const share: Record<string, number> = {} // scoped kind -> its allowance as % of the weekly limit
let scopedAt = 0
let isScopedSeen = false // the first reading only seeds the alerts
let plan: string | undefined

async function fetchScoped($: any) {
  const now = await $.clock.now()
  if (now - scopedAt < 60e3) return
  scopedAt = now
  try {
    const auth = await $.session.authorize()
    if (auth?.kind !== 'bearer') return
    const r = await $.http.fetch(USAGE_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
    if (!r.ok) return
    const body = JSON.parse(r.text)
    // weekly_scoped_shares points into limits[] by index.
    for (const sh of body.weekly_scoped_shares ?? []) {
      const l = body.limits?.[sh.limit_index]
      const name = l?.scope?.model?.display_name
      if (name && typeof sh.allowance_percent_of_weekly === 'number') share[`scoped:${name}`] = sh.allowance_percent_of_weekly
    }
    scoped = (body.limits ?? [])
      .filter((l: any) => l.kind === 'weekly_scoped' && l.scope?.model?.display_name && typeof l.percent === 'number')
      .map((l: any) => ({ kind: `scoped:${l.scope.model.display_name}`, percentUsed: l.percent, resetsAt: l.resets_at ?? undefined }))
    if (hasScoped()) {
      alerts($, scoped, !isScopedSeen)
      predict($, scoped, now)
      isScopedSeen = true
    }
    $.ui.invalidate('ui.render')
  } catch {} // keep the last reading
}

// The plan (claude_max, ...) as the login record names it: ~/.claude.json, or
// .claude.json inside CLAUDE_CONFIG_DIR. $.session.identity names it only for a pinned org.
async function readPlan($: any) {
  const root = (await $.session.info()).transcriptPath?.split(/[\\/]projects[\\/]/)[0]
  if (!root) return
  for (const p of [`${root}.json`, `${root}/.claude.json`]) {
    try {
      plan = JSON.parse(await $.fs.read(p)).oauthAccount?.organizationType
      if (plan) return $.ui.invalidate('ui.render')
    } catch {}
  }
}
// Unknown plan: show whatever scoped limit the server reports.
const hasScoped = () => plan === undefined || /max|ultra/i.test(plan)

const tok = (n: number) =>
  n >= 1000 ? `${(n / 1000).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}K` : String(n)

async function breakdown($: any): Promise<Breakdown | undefined> {
  const b = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
  if (!b) return undefined
  return {
    cats: b.categories.map(({ name, tokens, color, kind }: Cat) => ({ name, tokens, color, kind })),
    total: b.totalTokens,
    max: b.rawMaxTokens,
    mcp: b.mcpTools.map((t: any) => ({ name: t.name, sub: t.serverName, tokens: t.tokens })),
    mem: b.memoryFiles.map((f: any) => ({ name: f.path.split('/').pop(), sub: f.type, tokens: f.tokens })),
  }
}

// Rows like /context: used categories, then buffer and free space, then deferred
// schemas (outside the window, so no percent), then collapsible MCP tools and memory files.
function ctxView({ Box, Text, Button }: any, b: Breakdown, openKey: string, toggle: (k: string) => void) {
  const w = Math.max(...b.cats.map(c => c.name.length)) + 5 // name column, then at least 5 spaces
  const row = (key: string, color: string, name: string, tokens: number, right: string, dim = false) => (
    <Text key={key} dimColor={dim}>
      <Text color={color as any}>■ {name.padEnd(w)}</Text>
      {tok(tokens).padStart(7)}  {right.padStart(8)}
    </Text>
  )
  const pct = (n: number) => `${((n / b.max) * 100).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`
  const by = (k: Cat['kind']) => b.cats.filter(c => c.kind === k)
  const p = Math.round((b.total / b.max) * 100)
  const list = (k: string, label: string, items: Item[]) => (
    <Box flexDirection="column">
      <Button key={k} label={`${openKey === k ? 'v' : '>'} ${label}  ${items.length}`} onPress={() => toggle(k)} />
      {openKey === k &&
        items.map(i => (
          <Text key={i.sub + i.name} dimColor>
            {i.name.slice(0, w + 2).padEnd(w + 2)}{tok(i.tokens).padStart(7)}
          </Text>
        ))}
    </Box>
  )
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={color(p)}>{bar(p)}</Text> {p}% used · {tok(b.total)} / {b.max.toLocaleString('en-US')}
      </Text>
      <Box marginTop={1} flexDirection="column">
        {by('used').map(c => row(c.name, c.color, c.name, c.tokens, pct(c.tokens)))}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {[...by('buffer'), ...by('free')].map(c => row(c.name, c.color, c.name, c.tokens, pct(c.tokens)))}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {by('deferred').map(c => row(c.name, c.color, c.name, c.tokens, '—', true))}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {list('mcp', 'MCP tools', b.mcp)}
        {list('mem', 'Memory files', b.mem)}
      </Box>
    </Box>
  )
}

// The main conversation's prompt cache: { isWarm, expiresAt, ttl, recacheTokens }.
let cache: { isWarm: boolean; expiresAt?: number; recacheTokens?: number } | undefined

async function refresh($: any, u: any) {
  if (u.promptCache) cache = u.promptCache
  const bd = await breakdown($)
  await update($, usage, prev => ({
    breakdown: bd ?? prev.breakdown,
    limits: u.rateLimits,
    ctxPercent: u.context.percent,
    ctxTokens: u.context.tokens,
    ctxWindow: u.context.window,
    costUsd: u.cost?.usd,
    startedAt: u.startedAt ?? prev.startedAt, // a session.measure has none
  }))
}

// Weekly history: the last weekly reading of each local day, 14 days, in $.store so it
// outlives the session. Merged with the stored copy on write, so parallel sessions add up.
// shortcut: days are stepped in 24h, so a DST night can skip or repeat one; fine for a sparkline.
const HIST_KEY = 'weeklyHistory'
let hist: Record<string, number> = {}
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function record($: any, limits: Limit[]) {
  const w = limits.find(l => l.kind === 'seven_day')
  const k = day(Date.now())
  if (!w || hist[k] === w.percentUsed) return
  const stored = ((await $.store.get(HIST_KEY)) ?? {}) as Record<string, number>
  hist = Object.fromEntries(Object.entries({ ...hist, ...stored, [k]: w.percentUsed }).sort().slice(-14))
  await $.store.set(HIST_KEY, hist)
  $.ui.invalidate('ui.render')
}

// Use per day for the last 7 days: the day's rise over the day before, or the
// day's own value after a reset. A day with no reading counts as no use.
function daily(now: number): number[] {
  const out: number[] = []
  let prev: number | undefined
  for (let i = 7; i >= 0; i--) {
    const p = hist[day(now - i * 86400e3)] ?? prev
    if (i < 7) out.push(p === undefined || prev === undefined ? 0 : p >= prev ? p - prev : p)
    prev = p
  }
  return out
}
const SPARK = '▁▂▃▄▅▆▇█'
const spark = (xs: number[]) => {
  const top = Math.max(...xs, 1)
  return xs.map(x => SPARK[Math.min(7, Math.round((x / top) * 7))]).join('')
}

// Limit alerts: toast once per window when it passes 80 / 90 %, and when it resets.
const seen = new Set<string>()
const lastPct: Record<string, number> = {}
const pctAt: Record<string, number> = {} // when each lastPct was read
function alerts($: any, limits: Limit[], isQuiet: boolean) {
  for (const l of limits) {
    const w = win(l.kind)
    if (!w) continue
    const before = lastPct[l.kind]
    lastPct[l.kind] = l.percentUsed
    pctAt[l.kind] = Date.now()
    if (before !== undefined && before - l.percentUsed >= 20 && !isQuiet) {
      $.ui.toast(`${w.name.replace(/ limit$/, '')} limit reset (now ${l.percentUsed}%)`)
    }
    for (const t of [90, 80]) {
      const key = `${l.kind}:${t}:${l.resetsAt}`
      if (l.percentUsed < t) continue
      if (!seen.has(key) && !isQuiet) $.ui.toast(`${w.name.replace(/ limit$/, '')} limit at ${l.percentUsed}% (resets in ${dur(Date.parse(l.resetsAt ?? '') - Date.now())})`)
      seen.add(key)
      break
    }
  }
}

// Turn forecast: the main turn's own burn rate since it started, projected forward.
// Shown in the pane when that rate would fill a window before it resets and within
// FORECAST_MS (shortcut: linear on whole-point readings, so it stays silent until a
// turn has moved a window by at least one point). Kept until the next turn starts.
const FORECAST_MS = 60 * 60e3
let turn:
  | { at: number; pct: Record<string, number>; since: Record<string, number>; isRunning: boolean; hits: Record<string, { hitAt: number; pct: number }> }
  | undefined

function forecast(startPct: number, pct: number, elapsedMs: number, leftMs: number) {
  const delta = pct - startPct
  if (delta < 1 || elapsedMs < 60e3 || pct >= 100) return undefined
  const toFull = ((100 - pct) / delta) * elapsedMs
  return toFull < leftMs && toFull < FORECAST_MS ? toFull : undefined
}

function predict($: any, limits: Limit[], now: number) {
  if (!turn?.isRunning) return
  for (const l of limits) {
    const start = turn.pct[l.kind]
    if (!win(l.kind) || start === undefined) continue
    // A scoped (Fable) baseline can be minutes older than the turn: time from its reading.
    const from = l.kind.startsWith('scoped:') ? Math.min(turn.at, turn.since[l.kind] ?? turn.at) : turn.at
    const toFull = forecast(start, l.percentUsed, now - from, Date.parse(l.resetsAt ?? '') - now)
    if (toFull === undefined) delete turn.hits[l.kind]
    else turn.hits[l.kind] = { hitAt: now + toFull, pct: l.percentUsed }
  }
  $.ui.invalidate('ui.render')
}

function forecastView({ Box, Text }: any) {
  const hits = Object.entries(turn?.hits ?? {})
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="cyan">Task forecast</Text>
      {!turn ? (
        <Text dimColor>No task yet</Text>
      ) : hits.length === 0 ? (
        <Text color={turn.isRunning ? 'green' : undefined} dimColor={!turn.isRunning}>
          {turn.isRunning ? 'No limit in reach at this pace' : 'Last task: no limit in reach'}
        </Text>
      ) : (
        hits.map(([kind, h]) =>
          turn!.isRunning ? (
            <Text key={kind} color="red">
              {win(kind)?.name}: full in ~{dur(h.hitAt - Date.now())} at this pace ({h.pct}% now)
            </Text>
          ) : (
            <Text key={kind} dimColor>
              Last task was on pace to fill {win(kind)?.name} ({h.pct}% at last reading)
            </Text>
          ),
        )
      )}
    </Box>
  )
}

// Cache keep-alive: a fork over the session's own transcript re-reads the cached
// prefix, which renews its 1h lifetime. Each ping bills one cache read of the whole
// context plus a one-word reply.
// Stops after maxPings pings with no real turn in between (set in the tab).
const PING_MS = 50 * 60e3
let lastTurnAt = 0
let timer: { cancel: () => void } | undefined

async function ping($: any) {
  const now = await $.clock.now()
  if (now - lastTurnAt < PING_MS - 60e3) return
  const n = (await read($, pings)) + 1
  const max = await read($, maxPings)
  if (n > max) {
    await update($, keepWarm, () => false)
    timer?.cancel()
    timer = undefined
    $.ui.toast(`Cache keep-alive stopped: no activity for ~${Math.round((max * PING_MS) / 3600e3)}h`)
    return
  }
  await update($, pings, () => n)
  const r = await $.model.fork({ prompt: 'Reply with the single word: ok' })
  if (!r.isAnswered) $.ui.toast(`Cache keep-alive ping failed: ${r.reason}`)
}

function setKeepWarm($: any, isOn: boolean) {
  timer?.cancel()
  timer = isOn ? $.clock.every(PING_MS / 2, () => void ping($)) : undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const u = await $.session.usage()
    await refresh($, u)
    alerts($, u.rateLimits, true)
    hist = ((await $.store.get(HIST_KEY)) ?? {}) as Record<string, number>
    void record($, u.rateLimits)
    lastTurnAt = await $.clock.now()
    setKeepWarm($, await read($, keepWarm))
    void readHead($).catch(() => {})
    void readPlan($).catch(() => {})
    void fetchScoped($)
    $.clock.every(5 * 60e3, () => void fetchScoped($))
    // Redraw each minute so session time and countdowns follow the clock.
    $.clock.every(60e3, () => $.ui.invalidate('ui.render'))
    // Older builds may refuse backgroundColor: open again without it.
    void $.ui.open({ id: PANE, title: 'Usage', backgroundColor: 'transparent' }).catch(() => $.ui.open({ id: PANE, title: 'Usage' }))
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turn = { at: await $.clock.now(), pct: { ...lastPct }, since: { ...pctAt }, isRunning: true, hits: {} }
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await refresh($, e)
    predict($, e.rateLimits, await $.clock.now())
    alerts($, e.rateLimits, false)
    void record($, e.rateLimits)
    void fetchScoped($) // fresher Fable readings while a task runs, still at most once a minute
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if ((e as any).agentId === undefined && turn) {
      turn.isRunning = false
      $.ui.invalidate('ui.render')
    }
    if ((e as any).agentId === undefined && head.isUltraTurn) {
      head.isUltraTurn = false
      $.ui.invalidate('ui.render')
    }
    lastTurnAt = await $.clock.now()
    await update($, pings, () => 0)
    void fetchScoped($)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      head.model = e.model
      head.effort = e.effort // absent on a model without effort: hide it
      $.ui.invalidate('ui.render')
    }
    return yield* next(e)
  })

  // The engine's reminders: session ultracode on / still on / off, and the per-turn keyword.
  on('prompt.attachment', async ($, e, next) => {
    if ((e as any).agentId !== undefined) return next(e) // a subagent's or fork's rows
    const t = (e as any).type
    if (t === 'ultra_effort_enter') head.isUltraSession = true
    else if (t === 'ultra_effort_exit') head.isUltraSession = false
    else if (t === 'workflow_keyword_request') head.isUltraTurn = true
    else return next(e)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // /effort and /model show at once, before the next request confirms them.
  on('command.run', async ($, e, next) => {
    if (e.command === 'model' && cache?.isWarm && (cache.expiresAt ?? 0) > Date.now()) {
      const t = (await read($, usage)).ctxTokens
      if (t) $.ui.toast(`Switching models drops the warm prompt cache: the next prompt writes ~${tok(t)} tokens again`)
    }
    const r = await next(e)
    if (e.command === 'model') void readHead($).catch(() => {})
    if (e.command === 'effort') {
      const a = e.args.trim().toLowerCase()
      // On waits for the engine's ultra_effort_enter: /effort ultracode can be refused.
      if (a === 'off' || a === 'ultracode off' || LEVELS.includes(a)) head.isUltraSession = false
      if (LEVELS.includes(a)) head.effort = a
      $.ui.invalidate('ui.render')
    }
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const u = await read($, usage)
    const openKey = await read($, open)
    const isOn = await read($, keepWarm)
    const max = await read($, maxPings)
    const limits = u.limits.filter(l => WINDOWS[l.kind])
    const days = daily(Date.now())
    const hasHist = Object.keys(hist).length > 1
    const limitView = (name: string, l: Limit, ms: number) => {
      const p = pace(l.percentUsed, l.resetsAt, ms)
      return (
        <Box key={name} flexDirection="column" marginTop={1}>
          <Text bold color="cyan">{name}</Text>
          <Text>
            <Text color={color(l.percentUsed)}>{bar(l.percentUsed)}</Text> {l.percentUsed}%
          </Text>
          {share[l.kind] !== undefined && <Text dimColor>{share[l.kind]}% of the weekly limit</Text>}
          {p.left !== undefined && <Text dimColor>resets in {dur(p.left)}</Text>}
          {p.hint && <Text>{p.hint}</Text>}
          {p.hit && <Text color={p.isHot ? 'red' : 'green'}>{p.hit}</Text>}
          {l.kind === 'seven_day' && hasHist && (
            <Text>
              <Text dimColor>last 7 days </Text>
              <Text color="cyan">{spark(days)}</Text>
              <Text dimColor> +{days[6]}% today</Text>
            </Text>
          )}
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {head.model && (
          <Box marginBottom={1} flexDirection="column">
            <Text>
              <Text bold color={MODEL_COLOR[modelName(head.model).split(' ')[0]!] as any}>{modelName(head.model)}</Text>
              {head.effort !== undefined && (
                <Text>
                  <Text dimColor> · effort </Text>
                  <Text color={EFFORT_COLOR[String(head.effort)] as any}>{String(head.effort)}</Text>
                </Text>
              )}
              {(head.isUltraSession || head.isUltraTurn) && <Text bold color={ULTRA}> · ultracode</Text>}
            </Text>
            {cache && (cache.isWarm && (cache.expiresAt ?? 0) > Date.now() ? (
              <Text color="green">cache warm · expires in {dur((cache.expiresAt ?? 0) - Date.now())}</Text>
            ) : (
              <Text dimColor>cache cold{cache.recacheTokens ? ` · next prompt writes ~${tok(cache.recacheTokens)}` : ''}</Text>
            ))}
          </Box>
        )}
        <Text bold color="cyan">Context</Text>
        {u.breakdown ? ctxView({ Box, Text, Button }, u.breakdown, openKey, k => update($, open, () => (openKey === k ? '' : k))) : u.ctxPercent === undefined ? (
          <Text dimColor>no reading yet</Text>
        ) : (
          <Text>
            <Text color={color(u.ctxPercent)}>{bar(u.ctxPercent)}</Text> {u.ctxPercent}%
            {u.ctxTokens ? ` · ${Math.round(u.ctxTokens / 1000)}k / ${Math.round(u.ctxWindow / 1000)}k` : ''}
          </Text>
        )}
        <Box marginTop={1}><Text bold color="cyan">Session time</Text></Box>
        <Text>{u.startedAt ? dur(Date.now() - u.startedAt) : 'n/a'}</Text>
        <Box marginTop={1}><Text bold color="cyan">Session cost</Text></Box>
        <Text>{u.costUsd === undefined ? 'n/a' : `$${u.costUsd.toFixed(2)} (estimate)`}</Text>
        {limits.length === 0 && <Text dimColor>No subscription limits yet.</Text>}
        {limits.map(l => limitView(WINDOWS[l.kind]!.name, l, WINDOWS[l.kind]!.ms))}
        {hasScoped() &&
          scoped.filter(l => !l.resetsAt || Date.parse(l.resetsAt) > Date.now()).map(l => limitView(win(l.kind)!.name, l, win(l.kind)!.ms))}
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="cyan">Cache keep-alive</Text>
          <Button
            key="keepwarm"
            label={isOn ? 'on: ping every 50 min' : 'off'}
            onPress={async () => {
              await update($, keepWarm, () => !isOn)
              await update($, pings, () => 0)
              setKeepWarm($, !isOn)
            }}
          />
          <Input
            key="maxpings"
            label="Max idle pings (1-48)"
            value={String(max)}
            submitLabel="save"
            onSubmit={async v => {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 48) return $.ui.toast('Max idle pings: whole number 1-48')
              await update($, maxPings, () => n)
            }}
          />
        </Box>
        {forecastView({ Box, Text })}
      </Box>
    )
  })
}
