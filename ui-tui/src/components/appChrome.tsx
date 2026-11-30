import { Box, type ScrollBoxHandle, stringWidth, Text } from '@hermes/ink'
import { compactNumber } from '@hermes/shared/format'
import type { AccountUsageAccount, AccountUsageGroup, Usage } from '@hermes/shared/gateway-events'
import { useStore } from '@nanostores/react'
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import unicodeSpinners from 'unicode-animations'

import { $delegationState } from '../app/delegationStore.js'
import type { BatteryInfo, IndicatorStyle, Notice } from '../app/interfaces.js'
import { $isStatusRuleOccluded } from '../app/overlayStore.js'
import { useTurnSelector } from '../app/turnStore.js'
import { DEV_CREDITS_MODE } from '../config/env.js'
import { faces } from '../content/faces.js'
import { VERBS } from '../content/verbs.js'
import { fmtDuration } from '../domain/messages.js'
import { promptCacheLive, promptCacheTimeLeft, promptCacheWidestTimeLeft } from '../domain/usage.js'
import { stickyPromptFromViewport } from '../domain/viewport.js'
import { messages, t as tr } from '../i18n/runtime.js'
import { buildSubagentTree, treeTotals, widthByDepth } from '../lib/subagentTree.js'
import { pick } from '../lib/text.js'
import { useScrollbarSnapshot, useViewportSnapshot } from '../lib/viewportStore.js'
import type { Theme } from '../theme.js'
import type { Msg } from '../types.js'

import { scrollbarColors } from './overlayPrimitives.js'

const FACE_TICK_MS = 2500
const HEART_COLORS = ['#ff5fa2', '#ff4d6d']

// Keep verb segment width stable so status-bar content to the right doesn't
// jitter when the ticker rotates between short/long verbs.
export const VERB_PAD_LEN = VERBS.reduce((max, v) => Math.max(max, v.length), 0) + 1 // + ellipsis
export const padVerb = (verb: string) => `${verb}…`.padEnd(VERB_PAD_LEN, ' ')

// Compact alternates for the `emoji` and `ascii` indicator styles.
// Each entry is a fixed-width (display-width) glyph.
const EMOJI_FRAMES = ['☤ ', '🌀', '🤔', '✨', '🍵', '🔮']
const ASCII_FRAMES = ['|', '/', '-', '\\']

// Faster tick for spinner-style indicators — they read as motion only
// at frame rates closer to their authored interval.
const SPINNER_TICK_MS = 100

interface IndicatorRender {
  frame: string
  intervalMs: number
  // When false, FaceTicker hides the rotating verb and just shows the
  // glyph + duration.  Lets `unicode` stay minimal while the other
  // styles keep the verb-rotation flavour users associate with the
  // running… status.
  showVerb: boolean
}

export const UNICODE_SPINNER_STYLES = ['braille', 'orbit', 'breathe'] as const

export const renderIndicator = (
  style: IndicatorStyle,
  tick: number,
  unicodeSpinnerName: string = 'braille'
): IndicatorRender => {
  if (style === 'kaomoji') {
    const frames = faces()

    return { frame: frames[tick % frames.length] ?? '', intervalMs: FACE_TICK_MS, showVerb: true }
  }

  if (style === 'emoji') {
    return {
      frame: EMOJI_FRAMES[tick % EMOJI_FRAMES.length] ?? '☤ ',
      intervalMs: SPINNER_TICK_MS * 6,
      showVerb: true
    }
  }

  if (style === 'ascii') {
    return {
      frame: ASCII_FRAMES[tick % ASCII_FRAMES.length] ?? '|',
      intervalMs: SPINNER_TICK_MS,
      showVerb: true
    }
  }

  // 'unicode' — single-character spinner (fixed 1-col).  Style rotates
  // randomly per FaceTicker mount across braille/orbit/breathe so the
  // clean single-glyph presentation stays visually varied like the
  // tool/thinking spinners (#XXXXX). Authored intervals differ per style;
  // bound below at a safe minimum so React re-renders stay reasonable.
  // This style is for users who want the cleanest possible status, so no
  // verb rotation either.
  const spinner = unicodeSpinners[unicodeSpinnerName as keyof typeof unicodeSpinners] ?? unicodeSpinners.braille
  const frame = spinner.frames[tick % spinner.frames.length] ?? '⠋'

  return { frame, intervalMs: Math.max(SPINNER_TICK_MS, spinner.interval), showVerb: false }
}

// `EMOJI_FRAMES` is static, so measure its widest glyph once at module load
// instead of rescanning on every status render. `faces()` follows the active
// catalog, so its width is memoised per catalog table instead.
const EMOJI_FRAME_WIDTH = EMOJI_FRAMES.reduce((max, f) => Math.max(max, stringWidth(f)), 1)

let kaomojiWidthCache: { table: unknown; width: number } | null = null

const kaomojiFrameWidth = (): number => {
  const table = messages().content.faces

  if (kaomojiWidthCache?.table !== table) {
    kaomojiWidthCache = { table, width: Object.values(table).reduce((max, f) => Math.max(max, stringWidth(f)), 1) }
  }

  return kaomojiWidthCache.width
}

const indicatorFrameWidth = (style: IndicatorStyle): number => {
  if (style === 'kaomoji') {
    return kaomojiFrameWidth()
  }

  if (style === 'emoji') {
    return EMOJI_FRAME_WIDTH
  }

  // 'ascii' and 'unicode' are single-column glyphs.
  return 1
}

// Bounded width of the elapsed-time clock, derived from `fmtDuration` itself so
// the reservation/budget stays consistent with what actually renders (it emits
// a space between units, e.g. `59m 59s` / `99h 59m`). Durations beyond this
// (100h+) are left to clip rather than reserving unbounded width.
export const MAX_DURATION_WIDTH = Math.max(
  stringWidth(fmtDuration(59 * 60_000 + 59_000)), // "59m 59s"
  stringWidth(fmtDuration(99 * 3_600_000 + 59 * 60_000)) // "99h 59m"
)

// Display width to reserve for the busy indicator so its verb + elapsed-time
// tail can't shove the model off-screen on narrow terminals. Style-aware:
// `unicode` is a bare 1-col braille spinner with no verb, while kaomoji/emoji/
// ascii add a fixed-width verb; any style adds a bounded elapsed-time tail.
// Mirrors FaceTicker's `frame + verbSegment + durationSegment` layout.
export const busyIndicatorWidth = (style: IndicatorStyle, hasDuration: boolean): number => {
  const { showVerb } = renderIndicator(style, 0)
  const verb = showVerb ? 1 + VERB_PAD_LEN : 0
  // ` · ` plus the bounded clock (e.g. `59m 59s`).
  const duration = hasDuration ? stringWidth(' · ') + MAX_DURATION_WIDTH : 0

  return indicatorFrameWidth(style) + verb + duration
}

function FaceTicker({
  color,
  startedAt,
  style,
  verbOverride
}: {
  color: string
  startedAt?: null | number
  style: IndicatorStyle
  verbOverride?: string
}) {
  const [tick, setTick] = useState(() => Math.floor(Math.random() * 1000))
  const [verbTick, setVerbTick] = useState(() => Math.floor(Math.random() * VERBS.length))
  const [now, setNow] = useState(() => Date.now())
  const isOccluded = useStore($isStatusRuleOccluded)

  // Randomize which single-character spinner represents 'unicode' — mirrors
  // the tool/thinking spinners' pick-on-mount pattern (Spinner in
  // thinking.tsx) so users don't get the same glyph set every session.
  // Re-picks whenever `style` changes so switching /indicator styles (or
  // back to unicode) gets a fresh roll instead of sticking to the first one.
  const unicodeSpinnerName = useMemo(() => (style === 'unicode' ? pick(UNICODE_SPINNER_STYLES) : 'braille'), [style])

  // Pre-compute cadence + verb-visibility for the active style so an
  // `/statusbar indicator` switch re-arms the interval (and skips the verb timer
  // for verb-less styles like `unicode`) without leaving the previous
  // timer dangling. A frozen override (idle compaction) always shows the
  // verb so "compacting…" is visible even in unicode style (#97239).
  const { intervalMs, showVerb } = renderIndicator(style, 0, unicodeSpinnerName)
  const freezeVerb = Boolean(verbOverride)
  const displayVerb = freezeVerb || showVerb

  useEffect(() => {
    // An overlay is painted OVER the status rule (the modal widget slot, or a
    // floating panel growing up over the top rule), so every tick below is a
    // re-render nobody can see — in an Ink TUI that churn reads as the dialog
    // tearing.  Arm nothing while occluded.  The effect re-runs when the rule
    // is revealed again and re-seeds `now` from the wall clock, so the elapsed
    // read-out resumes live rather than frozen at the moment it was covered.
    // See `$isStatusRuleOccluded` for why this is NOT `$isBlocked`.
    if (isOccluded) {
      return
    }

    setNow(Date.now())

    const glyph = setInterval(() => setTick(n => n + 1), intervalMs)
    const clock = setInterval(() => setNow(Date.now()), 1000)
    // Verb timer is gated on `displayVerb` — `unicode` style hides the verb
    // entirely, so cycling `verbTick` would be an avoidable re-render. A
    // frozen override does not rotate.
    const verb = displayVerb && !freezeVerb ? setInterval(() => setVerbTick(n => n + 1), FACE_TICK_MS) : null

    return () => {
      clearInterval(glyph)
      clearInterval(clock)

      if (verb !== null) {
        clearInterval(verb)
      }
    }
  }, [displayVerb, freezeVerb, intervalMs, isOccluded])

  const { frame } = renderIndicator(style, tick, unicodeSpinnerName)
  const verb = verbOverride ?? VERBS[verbTick % VERBS.length] ?? ''
  const verbSegment = displayVerb ? ` ${padVerb(verb)}` : ''
  // Leading space keeps a gap between the frame and the duration when the
  // verb segment is hidden (e.g. `unicode` spinner style).  When the verb
  // IS shown, its trailing padding already provides the gap, so the extra
  // space is harmless.
  const durationSegment = startedAt ? ` · ${fmtDuration(now - startedAt)}` : ''

  return (
    <Text color={color}>
      {frame}
      {verbSegment}
      {durationSegment}
    </Text>
  )
}

function ctxBarColor(pct: number | undefined, t: Theme) {
  if (pct == null) {
    return t.color.muted
  }

  if (pct >= 95) {
    return t.color.statusCritical
  }

  if (pct > 80) {
    return t.color.statusBad
  }

  if (pct >= 50) {
    return t.color.statusWarn
  }

  return t.color.statusGood
}

function statusSessionCountLabel(count: number) {
  return tr('status.sessionCount', count)
}

// State values the app layer compares against ('ready', 'running…') are shown
// through the catalog; anything else (a live verb, a slash reply) passes through.
export function displayStatus(status: string): string {
  const s = messages().status

  if (status === 'ready') {
    return s.ready
  }

  if (status === 'running…') {
    return s.running
  }

  if (status === 'summoning hermes…') {
    return s.summoning
  }

  return status
}

// Colour the battery read-out by its (Python-computed) category. Inverted vs
// the context bar — a full battery is "good", an empty one "critical".
function batteryColor(info: BatteryInfo, t: Theme): string {
  if (info.category === 'good') {
    return t.color.statusGood
  }

  if (info.category === 'warn') {
    return t.color.statusWarn
  }

  if (info.category === 'bad') {
    return t.color.statusBad
  }

  if (info.category === 'critical') {
    return t.color.statusCritical
  }

  return t.color.muted
}

// Compact battery label: a bolt while charging, else a battery glyph.
// Renders `--` for an unknown percent so a null can never surface as "null%".
function batteryLabel(info: BatteryInfo): string {
  return `${info.plugged ? '⚡' : '🔋'} ${info.percent ?? '--'}%`
}

// Colour a credits notice by its level. The notice TEXT already carries its
// own glyph (⚠ • ✕ ✓) from the Python policy — we only tint it here, never
// prepend another glyph. `success` maps to the theme's green status colour.
function noticeColor(level: Notice['level'], t: Theme): string {
  if (level === 'error') {
    return t.color.error
  }

  if (level === 'warn') {
    return t.color.warn
  }

  if (level === 'success') {
    return t.color.statusGood
  }

  // 'info' / undefined — keep it readable but understated.
  return t.color.accent
}

function ctxBar(pct: number | undefined, w = 10) {
  const p = Math.max(0, Math.min(100, pct ?? 0))
  const filled = Math.round((p / 100) * w)

  return '■'.repeat(filled) + '·'.repeat(w - filled)
}

export function formatResetRemaining(resetAt: null | string | undefined, now = Date.now()) {
  if (!resetAt) {
    return ''
  }

  const reset = Date.parse(resetAt)

  if (!Number.isFinite(reset)) {
    return ''
  }

  const minutes = Math.max(0, Math.ceil((reset - now) / 60_000))

  if (minutes === 0) {
    return 'now'
  }

  if (minutes >= 24 * 60) {
    const days = Math.floor(minutes / (24 * 60))
    const hours = Math.floor((minutes % (24 * 60)) / 60)

    return hours ? `${days}d ${hours}h` : `${days}d`
  }

  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60

  return hours ? `${hours}h${mins ? ` ${mins}m` : ''}` : `${mins}m`
}

function quotaColor(pct: number, t: Theme) {
  return pct >= 90 ? t.color.error : pct >= 70 ? t.color.warn : t.color.statusGood
}

const QUOTA_PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'A\\',
  'opencode-go': 'go',
  'openai-codex': 'codex'
}

const QUOTA_PERIOD_LABELS: Record<string, string> = { '5h': '5h', '7d': '7d', monthly: 'mo' }
// Per-model weekly sub-windows are too noisy for a one-line row.
const QUOTA_SKIPPED_PERIODS = new Set(['opus 7d', 'sonnet 7d'])
const QUOTA_FRESH_AGE_S = 1 * 3600
const QUOTA_NORMAL_AGE_S = 8 * 3600
const QUOTA_WARN_AGE_S = 24 * 3600
// An account read older than this shows its compact age (`·45m`) on its sub-row.
const QUOTA_ACCOUNT_STALE_AGE_S = 30 * 60

/** Compact age read-out for the staleness marker: `45m`, `2h`, `3d`. */
export function formatAgeCompact(ageS: number) {
  const minutes = Math.max(0, Math.floor(ageS / 60))

  if (minutes < 60) {
    return `${minutes}m`
  }

  const hours = Math.floor(minutes / 60)

  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/** Per-provider freshness marker (`◷ 45m`) or an error marker when no age is available. */
export function quotaStaleMarker(
  group: Pick<AccountUsageGroup, 'age_s' | 'error' | 'multi_account' | 'multi_account_count'>
) {
  const age = typeof group.age_s === 'number' && Number.isFinite(group.age_s) ? group.age_s : null

  if (age !== null) {
    return `◷ ${formatAgeCompact(age)}`
  }

  // A multi-account pool has no single quota. Name its size (`·2 accounts`) from the live
  // credential count the wire carries — never `·multi`, and never the literal `err` (the wire's
  // `{status: 0, message: "multi_account"}` marker reads 0 as falsy).
  if (group.multi_account) {
    return typeof group.multi_account_count === 'number' ? `·${group.multi_account_count} accounts` : ''
  }

  return group.error ? `·${group.error.status || 'err'}` : ''
}

/** Per-account read marker: a rate-limited read (`·429`) or a failed read (`·err`), else ''. */
export function accountReadMarker(account: Pick<AccountUsageAccount, 'read_health' | 'error_status'>): string {
  if (account.error_status === 429) {
    return '·429'
  }

  if (account.read_health === 'error') {
    return '·err'
  }

  return ''
}

/** Per-account sub-row marker: a 429 read, a failed read, or a stale age (`·45m`). */
export function accountStaleMarker(
  account: Pick<AccountUsageAccount, 'read_health' | 'age_s' | 'error_status'>
): string {
  const read = accountReadMarker(account)

  if (read) {
    return read
  }

  const age = typeof account.age_s === 'number' && Number.isFinite(account.age_s) ? account.age_s : null

  return age !== null && age >= QUOTA_ACCOUNT_STALE_AGE_S ? `·${formatAgeCompact(age)}` : ''
}

/** `sha256:6e4e98…` → `6e4e98`; a label-less account still needs a stable short id. */
export function shortFingerprint(fingerprint: string | null | undefined): string {
  const raw = String(fingerprint ?? '')

  if (!raw) {
    return 'account'
  }

  const digest = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw

  return digest.slice(0, 6)
}

/**
 * The account a rendered row speaks for: the synthetic row's own credential, else the sole account
 * of a 1-account group. A row with no account (a legacy group, or a pool with no per-account view)
 * speaks for nothing and carries only the group's own marker.
 */
function groupLineAccount(group: QuotaDisplayGroup): AccountUsageAccount | null {
  if (group.quotaAccount) {
    return group.quotaAccount
  }

  const accounts = group.accounts ?? []

  return accounts.length > 0 ? accounts[0]! : null
}

/**
 * The provider-line badge for a per-account group (D29): the `overflow` / `exhausted` state of
 * the account the line speaks for, or null when that account is covered. Never dropped while
 * the group renders.
 */
function quotaAccountBadge(account: AccountUsageAccount | null): {
  role: 'exhausted' | 'overflow'
  text: string
} | null {
  if (!account) {
    return null
  }

  if (account.state === 'overflow') {
    return { role: 'overflow', text: ` overflow${account.metered ? '(metered)' : ''}` }
  }

  if (account.state === 'exhausted') {
    return { role: 'exhausted', text: ' exhausted' }
  }

  return null
}

function quotaFreshnessColor(ageS: number, t: Theme) {
  if (ageS <= QUOTA_FRESH_AGE_S) {
    return t.color.statusGood
  }

  if (ageS <= QUOTA_NORMAL_AGE_S) {
    return t.color.muted
  }

  if (ageS <= QUOTA_WARN_AGE_S) {
    return t.color.statusWarn
  }

  return t.color.statusBad
}

/** `account_usage_all` from a usage payload, or [] when absent / malformed. */
export function accountUsageGroups(usage: Usage): AccountUsageGroup[] {
  const raw: unknown = usage.account_usage_all

  if (!Array.isArray(raw)) {
    return []
  }

  return raw.filter(
    (group): group is AccountUsageGroup =>
      !!group && typeof group === 'object' && typeof group.provider === 'string' && Array.isArray(group.windows)
  )
}

/**
 * A quota group plus the client-side hints `expandAccountGroups` adds to a per-account row.
 * `quotaLabel` overrides the provider alias for one expanded account (`go:1`); `quotaAccount` is
 * the credential that row speaks for, so its own state badge and read marker render on the row.
 */
export interface QuotaDisplayGroup extends AccountUsageGroup {
  quotaLabel?: string
  quotaAccount?: AccountUsageAccount
}

/**
 * Expand every multi-account `quota_aware` pool into one row per account (D19/D43): each synthetic
 * row keeps the group's provider, carries THAT account's own `windows`, `age_s` and read state, and
 * is labelled `<alias>:<n>` in accounts order (the wire order = credential priority, stable). The
 * SERVING account's numbers are no longer borrowed by a collapsed provider line. Groups with 0 or 1
 * accounts pass through untouched — no entry is added or dropped.
 */
export function expandAccountGroups(groups: AccountUsageGroup[]): QuotaDisplayGroup[] {
  return groups.flatMap((group): QuotaDisplayGroup[] => {
    const accounts = group.accounts ?? []

    if (accounts.length <= 1) {
      return [group]
    }

    const alias = QUOTA_PROVIDER_LABELS[group.provider] ?? group.provider

    return accounts.map((account, index) => ({
      ...group,
      accounts: [],
      error: null,
      multi_account: null,
      windows: account.windows ?? [],
      age_s: account.age_s ?? null,
      quotaLabel: `${alias}:${index + 1}`,
      quotaAccount: account
    }))
  })
}

export interface QuotaSegment {
  bold?: boolean
  color: string
  dim?: boolean
  key: string
  text: string
}

type QuotaColorRole = 'active' | 'body' | 'exhausted' | 'freshness' | 'hint' | 'muted' | 'overflow' | 'quota'

interface QuotaPiece {
  dim?: boolean
  freshnessAgeS?: number
  pct?: number
  role: QuotaColorRole
  text: string
}

/** Clip a string to at most `limit` display columns (wide glyphs counted as they render). */
function clipToWidth(text: string, limit: number): string {
  let out = ''
  let used = 0

  for (const char of text) {
    const charWidth = stringWidth(char)

    if (used + charWidth > limit) {
      break
    }

    out += char
    used += charWidth
  }

  return out
}

/**
 * Lay out the multi-provider quota groups into `budget` columns, degrading progressively until it
 * fits: drop reset countdowns, then the 5h windows, then whole groups from the end.
 *
 * Every group renders exactly ONE provider row carrying its OWN windows (D43). A `quota_aware`
 * pool's multi-account groups have already been split into one synthetic row per account by
 * `expandAccountGroups`, so a row's numbers are always that account's own — never a sum, an
 * average, or the SERVING account's borrowed numbers.
 */
export function layoutQuotaGroups(
  groups: QuotaDisplayGroup[],
  budget: number,
  t: Theme,
  now = Date.now(),
  activeProvider?: string | null,
  leadingSeparator = true,
  options: { allowNumberless?: boolean; protectActive?: boolean } = {}
) {
  const { allowNumberless = false, protectActive = false } = options
  const activeIndex = groups.findIndex(group => group.provider === activeProvider)

  const keep = (count: number) =>
    groups
      .map((group, gi) => ({ gi, group }))
      .filter(({ gi }) => gi < count - (activeIndex >= count ? 1 : 0) || gi === activeIndex)

  type FiveHour = 'all' | 'active' | 'none'

  // `details` carries the window percentages; `freshness` the `◷ age` marker. Both are dropped in
  // the last-resort layouts so the row keeps its identity (`go:2`) and state badge instead of
  // vanishing when a narrow terminal cannot fit its numbers.
  const build = (count: number, resets: boolean, fiveHour: FiveHour, details = true, freshness = true) =>
    keep(count).map(({ gi, group }) => {
      const label = group.quotaLabel ?? QUOTA_PROVIDER_LABELS[group.provider] ?? group.provider
      const marker = quotaStaleMarker(group)
      const freshnessAgeS = typeof group.age_s === 'number' && Number.isFinite(group.age_s) ? group.age_s : null
      const hasFreshnessAge = freshnessAgeS !== null
      const showFreshness = freshness && hasFreshnessAge
      const lineAccount = groupLineAccount(group)

      const separator = !leadingSeparator && gi === 0 ? '' : ' │'

      const pieces: QuotaPiece[] = [
        ...(showFreshness
          ? [{ freshnessAgeS, role: 'freshness' as const, text: `${separator} ${marker}` }]
          : separator
            ? [{ role: 'muted' as const, text: separator }]
            : []),
        { role: gi === activeIndex ? 'active' : 'body', text: ` ${label}` }
      ]

      let windowCount = 0

      for (const window of details ? (group.windows ?? []) : []) {
        if (QUOTA_SKIPPED_PERIODS.has(window.period)) {
          continue
        }

        if (window.period === '5h' && (fiveHour === 'none' || (fiveHour === 'active' && gi !== activeIndex))) {
          continue
        }

        const used = Math.max(0, Math.min(100, Math.round(Number(window.used_percent) || 0)))
        const periodLabel = QUOTA_PERIOD_LABELS[window.period] ?? window.period
        const reset = resets ? formatResetRemaining(window.reset_at, now) : ''
        const first = windowCount++ === 0

        if (!first) {
          pieces.push({ role: 'muted', text: '·' })
        }

        pieces.push({
          pct: used,
          role: 'quota',
          text: `${first ? ' ' : ''}${periodLabel} ${used}%${reset ? ` ↻ ${reset}` : ''}`
        })
      }

      const badge = quotaAccountBadge(lineAccount)

      if (badge) {
        pieces.push({ role: badge.role, text: badge.text })
      }

      // The account the row speaks for carries its own read marker (`·429` / `·err`); a row with no
      // account falls back to the group's marker (`·N accounts` for a pool with no per-account data).
      const readMarker = lineAccount ? accountReadMarker(lineAccount) : ''

      if (readMarker) {
        pieces.push({ role: 'muted', text: ` ${readMarker}` })
      } else if (marker && !hasFreshnessAge) {
        pieces.push({ role: 'muted', text: ` ${marker}` })
      }

      if (group.hint) {
        pieces.push({ role: 'hint', text: ` ${group.hint}` })
      }

      return { gi, pieces }
    })

  const width = (layout: ReturnType<typeof build>) =>
    layout.reduce((sum, g) => sum + g.pieces.reduce((acc, p) => acc + stringWidth(p.text), 0), 0)

  // Last resort: clip a layout to `limit` columns, keeping the leading pieces (separator, label,
  // state badge) whole where they fit and trimming the one that overruns. Never returns [] for a
  // positive budget, so a row that has an account to show never clears entirely.
  const clipLayout = (layout: ReturnType<typeof build>, limit: number): ReturnType<typeof build> => {
    if (limit <= 0) {
      return []
    }

    const out: ReturnType<typeof build> = []
    let left = limit

    for (const { gi, pieces } of layout) {
      const kept: QuotaPiece[] = []

      for (const piece of pieces) {
        if (left <= 0) {
          break
        }

        const pieceWidth = stringWidth(piece.text)

        if (pieceWidth <= left) {
          kept.push(piece)
          left -= pieceWidth

          continue
        }

        const clipped = clipToWidth(piece.text, left)

        if (clipped) {
          kept.push({ ...piece, text: clipped })
        }

        left = 0

        break
      }

      if (kept.length) {
        out.push({ gi, pieces: kept })
      }
    }

    return out
  }

  const candidates: ReturnType<typeof build>[] = [build(groups.length, true, 'all'), build(groups.length, false, 'all')]

  for (let count = groups.length; count >= 1; count--) {
    candidates.push(build(count, false, 'active'))
  }

  for (let count = groups.length; count >= 1; count--) {
    candidates.push(build(count, false, 'none'))
  }

  // The session's own account must never leave its row: when even the numberless windows are too
  // wide, the row keeps that account's identity and state badge (`go:2 overflow(metered)`) instead
  // of clearing — a live, metered account must not be hidden from the session using it (D43).
  // A real footer row never clears: `allowNumberless` keeps each account's identity and badge by
  // dropping its window percentages; `protectActive` is the last-resort clip for the row that owns
  // the session's account. Both are off for the sub-budget probes that only decide whether the
  // aligned table can be used.
  if (allowNumberless) {
    for (let count = groups.length; count >= 1; count--) {
      candidates.push(build(count, false, 'none', false))
    }
  }

  const chosen =
    candidates.find(layout => width(layout) <= budget) ??
    (protectActive && activeIndex >= 0 ? clipLayout(build(1, false, 'none', false, false), budget) : [])

  return chosen.flatMap(({ gi, pieces }) =>
    pieces.map((piece, pi): QuotaSegment => ({
      bold: piece.role === 'active' ? true : undefined,
      color:
        piece.role === 'quota'
          ? quotaColor(piece.pct ?? 0, t)
          : piece.role === 'freshness'
            ? quotaFreshnessColor(piece.freshnessAgeS ?? 0, t)
            : piece.role === 'body'
              ? t.color.text
              : piece.role === 'overflow'
                ? t.color.warn
                : piece.role === 'exhausted'
                  ? t.color.error
                  : piece.role === 'hint'
                    ? t.color.warn
                    : piece.role === 'active'
                      ? t.color.text
                      : t.color.muted,
      dim: piece.dim ?? (piece.role === 'muted' && pi > 0),
      key: `${gi}-${pi}`,
      text: piece.text
    }))
  )
}

// Fixed label gutter (`─ ctx` / `─ other`) so both capacity rows start their content in one column.
const CAPACITY_LABEL_WIDTH = stringWidth('─ other')

function quotaTextNodes(segments: QuotaSegment[]): ReactNode[] {
  return segments.map(item => (
    <Text bold={item.bold} color={item.color} dim={item.dim} key={item.key}>
      {item.text}
    </Text>
  ))
}

function CapacityTableRow({
  left,
  leftContentWidth,
  leftWidth,
  rightQuota,
  t
}: {
  left: ReactNode
  leftContentWidth: number
  leftWidth: number
  rightQuota: QuotaSegment[]
  t: Theme
}) {
  const padding = Math.max(0, leftWidth - leftContentWidth)

  return (
    <Box flexDirection="row" height={1} overflow="hidden">
      {left}
      {padding ? <Text>{' '.repeat(padding)}</Text> : null}
      {rightQuota.length ? <Text color={t.color.muted}>│</Text> : null}
      {quotaTextNodes(rightQuota)}
    </Box>
  )
}

function CapacityRow({
  bar,
  barColor,
  cols,
  contextMark,
  activeProvider,
  ctxLabel,
  quotaGroups = [],
  quotaWindows,
  t,
  pct
}: {
  /** Provider of the running session; its group label is highlighted and never dropped. */
  activeProvider?: string | null
  bar?: string
  barColor: string
  /** Terminal width; the quota segments degrade to fit. Unbounded when omitted. */
  cols?: number
  /** `~` when the context occupancy is estimated, not measured (upstream's mark). */
  contextMark?: string
  ctxLabel: string
  pct?: number
  /** Every connected subscription provider (`account_usage_all`). Wins over `quotaWindows`. */
  quotaGroups?: QuotaDisplayGroup[]
  quotaWindows: NonNullable<Usage['account_usage']>['windows']
  t: Theme
}) {
  const hasQuota = quotaGroups.length > 0 || quotaWindows.length > 0
  const prefix = ctxLabel ? `─ ctx ${ctxLabel}` : hasQuota ? '─ usage' : ''
  const width = cols && cols > 0 ? Math.floor(cols) : 9999
  let budget = Math.max(0, width - stringWidth(prefix))
  const barText = bar && pct != null ? ` ${bar} ${contextMark ?? ''}${pct}%` : ''
  const showBar = !!barText && budget >= stringWidth(barText)

  if (showBar) {
    budget -= stringWidth(barText)
  }

  const quota: QuotaSegment[] = quotaGroups.length
    ? layoutQuotaGroups(quotaGroups, budget, t, Date.now(), activeProvider, true, {
        allowNumberless: true,
        protectActive: !!activeProvider
      })
    : quotaWindows.flatMap(window => {
        const used = Math.max(0, Math.min(100, Math.round(window.used_percent)))
        const reset = formatResetRemaining(window.reset_at)
        const compact = ` │ ${window.period} ${used}%`
        const full = reset ? `${compact} ↻ ${reset}` : compact
        const chosen = budget >= stringWidth(full) ? full : budget >= stringWidth(compact) ? compact : ''

        if (!chosen) {
          return []
        }

        budget -= stringWidth(chosen)

        return [{ color: quotaColor(used, t), key: window.period, text: chosen }]
      })

  return (
    <Box flexDirection="row" height={1} overflow="hidden">
      <Text color={t.color.muted}>{prefix}</Text>
      {showBar ? <Text color={barColor}> {barText}</Text> : null}
      {quotaTextNodes(quota)}
    </Box>
  )
}

// `minLeftContent` is the display width of the high-priority left segments
// (status indicator + model). Reserving it makes the cwd/branch
// segment on the right yield FIRST on narrow terminals, instead of squeezing
// the loading indicator and model down to nothing.
export function statusRuleWidths(cols: number, cwdLabel: string, minLeftContent = 0) {
  const width = Math.max(1, Math.floor(cols || 1))
  const desiredSeparatorWidth = width >= 24 ? 3 : 1
  const baseMinLeft = width >= 24 ? 8 : 1
  // Never reserve more than the terminal width; never less than the historical
  // floor. With the default `minLeftContent = 0` this is identical to the old
  // behaviour, so callers that don't pass content are unaffected.
  const minLeftWidth = Math.min(width, Math.max(baseMinLeft, Math.floor(minLeftContent)))
  const maxRightWidth = Math.max(0, width - desiredSeparatorWidth - minLeftWidth)

  if (!cwdLabel || maxRightWidth <= 0) {
    return { leftWidth: width, rightWidth: 0, separatorWidth: 0 }
  }

  const rightWidth = Math.max(0, Math.min(stringWidth(cwdLabel), maxRightWidth))
  const separatorWidth = rightWidth > 0 ? desiredSeparatorWidth : 0
  const leftWidth = Math.max(1, width - separatorWidth - rightWidth)

  return { leftWidth, rightWidth, separatorWidth }
}

// Progressive disclosure for the status rule's lower-priority tail segments.
// As the terminal narrows we shed the least important pieces first (cost →
// bg → voice → compressions → duration → context bar), and below the bar
// breakpoint the context read-out collapses to a bare token count. Status and
// model are never gated here — they're guaranteed room by `statusRuleWidths`.
export interface StatusBarSegments {
  bar: boolean
  bg: boolean
  cacheHit: boolean
  compactCtx: boolean
  compressions: boolean
  duration: boolean
  latency: boolean
  subagents: boolean
  tps: boolean
  voice: boolean
}

export function statusBarSegments(cols: number): StatusBarSegments {
  const w = Math.max(1, Math.floor(cols || 1))

  return {
    compactCtx: w < 72,
    bar: w >= 72,
    duration: w >= 76,
    compressions: w >= 80,
    voice: w >= 84,
    bg: w >= 88,
    subagents: w >= 92,
    cacheHit: w >= 96,
    latency: w >= 104,
    tps: w >= 110
  }
}

function SpawnHud({ t }: { t: Theme }) {
  // Tight HUD that only appears when the session is actually fanning out.
  // Colour escalates to warn/error as depth or concurrency approaches the cap.
  const delegation = useStore($delegationState)
  const subagents = useTurnSelector(state => state.subagents)

  const tree = useMemo(() => buildSubagentTree(subagents), [subagents])
  const totals = useMemo(() => treeTotals(tree), [tree])

  if (!totals.descendantCount && !delegation.paused) {
    return null
  }

  const maxDepth = delegation.maxSpawnDepth
  const maxConc = delegation.maxConcurrentChildren
  const depth = Math.max(0, totals.maxDepthFromHere)
  const active = totals.activeCount

  // `max_concurrent_children` is a per-parent cap, not a global one.
  // `activeCount` sums every running agent across the tree and would
  // over-warn for multi-orchestrator runs.  The widest level of the tree
  // is a closer proxy to "most concurrent spawns that could be hitting a
  // single parent's slot budget".
  const widestLevel = widthByDepth(tree).reduce((a, b) => Math.max(a, b), 0)
  const depthRatio = maxDepth ? depth / maxDepth : 0
  const concRatio = maxConc ? widestLevel / maxConc : 0
  const ratio = Math.max(depthRatio, concRatio)

  const color = delegation.paused || ratio >= 1 ? t.color.error : ratio >= 0.66 ? t.color.warn : t.color.muted

  const pieces: string[] = []

  if (delegation.paused) {
    pieces.push(tr('status.paused'))
  }

  if (totals.descendantCount > 0) {
    const depthLabel = maxDepth ? `${depth}/${maxDepth}` : `${depth}`
    pieces.push(`d${depthLabel}`)

    if (active > 0) {
      // Label pairs the widest-level count (drives concRatio above) with
      // the total active count for context.  `W/cap` triggers the warn,
      // `+N` is everything else currently running across the tree.
      const extra = Math.max(0, active - widestLevel)
      const widthLabel = maxConc ? `${widestLevel}/${maxConc}` : `${widestLevel}`
      const suffix = extra > 0 ? `+${extra}` : ''
      pieces.push(`⚡${widthLabel}${suffix}`)
    }
  }

  const atCap = depthRatio >= 1 || concRatio >= 1

  return (
    <Text color={color}>
      {atCap ? ' │ ⚠ ' : ' │ '}
      {pieces.join(' ')}
    </Text>
  )
}

function SessionDuration({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  const isOccluded = useStore($isStatusRuleOccluded)

  useEffect(() => {
    // Paused only while an overlay actually covers the status rule — see
    // FaceTicker.  The `setNow` below already re-seeds from the wall clock
    // on every re-arm, so it doubles as the reveal catch-up.
    if (isOccluded) {
      return
    }

    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)

    return () => clearInterval(id)
  }, [isOccluded, startedAt])

  return fmtDuration(now - startedAt)
}

function IdleSince({ endedAt }: { endedAt: number }) {
  // Time since the last final agent response. Re-ticks every second like
  // SessionDuration so the read-out stays live while the session idles.
  const [now, setNow] = useState(() => Date.now())
  const isOccluded = useStore($isStatusRuleOccluded)

  useEffect(() => {
    // Paused only while an overlay actually covers the status rule — see
    // FaceTicker.  The `setNow` below re-seeds from the wall clock on reveal
    // so the idle read-out is not frozen when the overlay closes.
    if (isOccluded) {
      return
    }

    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)

    return () => clearInterval(id)
  }, [endedAt, isOccluded])

  return `✓ ${fmtDuration(now - endedAt)}`
}

// The prompt cache's live/cold read-out: judged against the wall clock every second, so it flips to
// cold at the deadline with no new frame (a keep-alive's `session.usage` moves the deadline on).
function PromptCacheState({ t, warmUntil }: { t: Theme; warmUntil: number }) {
  const [now, setNow] = useState(() => Date.now())
  const isOccluded = useStore($isStatusRuleOccluded)

  useEffect(() => {
    if (isOccluded) {
      return
    }

    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)

    return () => clearInterval(id)
  }, [isOccluded, warmUntil])

  const live = promptCacheLive(warmUntil, now)

  return (
    <Text color={live ? t.color.statusGood : t.color.statusWarn}>
      {live ? `${tr('status.cacheLive')} ${promptCacheTimeLeft(warmUntil, now)}` : tr('status.cacheCold')}
    </Text>
  )
}

interface PauseSegmentsProps {
  busy: boolean
  fits: (width: number) => boolean
  lastTurnEndedAt?: null | number
  ok: (name: string) => boolean
  segs: StatusBarSegments
  t: Theme
  warmUntil?: null | number
}

/** The two read-outs about the pause before your next message, each taking tail budget in turn (the
 *  caller's priority order): the idle clock since the last final response (hidden while busy, where the
 *  FaceTicker's elapsed tail covers the live turn, and before the first turn completes), then the prompt
 *  cache's live/cold state (hidden while its window is unknown). Both share the duration breakpoint. */
function pauseSegments({ busy, fits, lastTurnEndedAt, ok, segs, t, warmUntil }: PauseSegmentsProps): ReactNode {
  const sep = stringWidth(' │ ')
  const idleShown = segs.duration && !busy && ok('idle_since') && lastTurnEndedAt != null
  const showIdle = idleShown && fits(sep + stringWidth('✓ ') + MAX_DURATION_WIDTH)
  const cacheKnown = segs.duration && ok('cache_state') && promptCacheLive(warmUntil, 0) !== undefined
  // The countdown ticks on its own and can widen (`1m` → `<1m`), so reserve the widest label it reaches.
  const liveLabel = cacheKnown ? `${tr('status.cacheLive')} ${promptCacheWidestTimeLeft(warmUntil!, Date.now())}` : ''
  const cacheWidth = Math.max(stringWidth(liveLabel), stringWidth(tr('status.cacheCold')))
  const showCache = cacheKnown && fits(sep + cacheWidth)

  return (
    <>
      {showIdle ? (
        <Text color={t.color.muted} wrap="truncate-end">
          {' │ '}
          <IdleSince endedAt={lastTurnEndedAt!} />
        </Text>
      ) : null}
      {showCache ? (
        <Text color={t.color.muted} wrap="truncate-end">
          {' │ '}
          <PromptCacheState t={t} warmUntil={warmUntil!} />
        </Text>
      ) : null}
    </>
  )
}

// `wire` is the level the route actually sends (session.info.reasoning_effort_wire):
// a clamped Hermes step such as `ultra` reads `ultra→max`, like the CLI's
// "ultra (sends max on this route)", never as a distinct wire level (#61634).
const effortLabel = (effort?: string, wire?: string) => {
  const value = String(effort ?? '')
    .trim()
    .toLowerCase()

  const sent = String(wire ?? '')
    .trim()
    .toLowerCase()

  if (!value || value === 'medium' || value === 'normal' || value === 'default') {
    return ''
  }

  return sent && sent !== value ? `${value}→${sent}` : value
}

const shortModelLabel = (model: string) =>
  model
    .split('/')
    .pop()!
    .replace(/^claude[-_]/, '')
    .replace(/^anthropic[-_]/, '')
    .replace(/[-_]/g, ' ')
    .replace(/\b(\d+)\s+(\d+)\b/g, '$1.$2')
    .trim()

const modelLabel = (model: string, effort?: string, fast?: boolean, effortWire?: string) =>
  [shortModelLabel(model), effortLabel(effort, effortWire), fast ? tr('status.fast') : ''].filter(Boolean).join(' ')

export function GoodVibesHeart({ tick, t }: { tick: number; t: Theme }) {
  const [active, setActive] = useState(false)
  const [color, setColor] = useState(t.color.accent)

  useEffect(() => {
    if (tick <= 0) {
      return
    }

    const palette = [t.color.error, t.color.warn, t.color.accent]
    setColor(palette[Math.floor(Math.random() * palette.length)]!)
    setActive(true)

    const id = setTimeout(() => setActive(false), 650)

    return () => clearTimeout(id)
  }, [t.color.accent, t.color.error, t.color.warn, tick])

  if (!active) {
    return null
  }

  return <Text color={color}>♥</Text>
}

export function StatusRule({
  battery,
  focusView,
  cwdLabel,
  cols,
  busy,
  compacting = false,
  status,
  statusBarFields = null,
  statusColor,
  model,
  modelFast,
  modelReasoningEffort,
  modelReasoningEffortWire,
  indicatorStyle = 'kaomoji',
  notice,
  usage,
  bgCount,
  lastTurnEndedAt,
  liveSessionCount,
  sessionTitle,
  sessionStartedAt,
  turnStartedAt,
  voiceLabel,
  onSessionCountClick,
  t
}: StatusRuleProps) {
  // Not a hook: tests call StatusRule as a plain function, and the rule re-renders on every tick anyway.
  const T = messages()
  const pct = usage.context_percent ?? undefined
  const contextMark = usage.context_estimated ? '~' : ''
  const barColor = ctxBarColor(pct, t)
  const segs = statusBarSegments(cols)

  // display.status_bar.fields visibility gate (same key + names as the
  // classic CLI bar). null = user hasn't customized → everything shows.
  const ok = (name: string) => statusBarFields === null || statusBarFields.has(name)

  // On narrow terminals the context read-out collapses to a bare token count
  // (`12k tok`) and the visual fill bar is dropped entirely.
  const ctxLabel =
    ok('context_detail') || ok('context_pct')
      ? usage.context_max
        ? segs.compactCtx
          ? `${contextMark}${compactNumber(usage.context_used ?? 0)} tok`
          : `${contextMark}${compactNumber(usage.context_used ?? 0)}/${compactNumber(usage.context_max ?? 0)}`
        : (usage.total ?? 0) > 0
          ? `${compactNumber(usage.total)} tok`
          : ''
      : ''

  const bar = !segs.compactCtx && usage.context_max && ok('context_pct') ? ctxBar(pct) : ''
  const modelText = modelLabel(model, modelReasoningEffort, modelFast, modelReasoningEffortWire)

  // Battery read-out — the first (pinned) status-bar element when enabled.
  const showBattery = !!battery && battery.available && battery.percent != null && ok('battery')
  const batteryText = showBattery ? batteryLabel(battery!) : ''
  const batteryColorVal = showBattery ? batteryColor(battery!, t) : ''
  const batteryWidth = showBattery ? stringWidth(`${batteryText} │ `) : 0

  // A credits notice replaces the status/verb slot, but only when idle —
  // while busy the FaceTicker always wins (R1 render priority). The notice
  // text carries its own glyph; we only tint it (R1) and let it shrink (R3-M7).
  const showNotice = !busy && !!notice?.text
  // The notice slot is shrinkable (flexShrink={1}, truncate-end), so reserve
  // only a small bounded width for it in the essentials budget — enough that
  // a short notice never gets crushed, but a long one ellipsizes instead of
  // shoving `model │ ctx` off-screen (R3-M7). Cap at the notice's own width
  // so short notices reserve exactly what they need.
  const NOTICE_RESERVE_MAX = 24
  const noticeReserve = showNotice ? Math.min(stringWidth(notice!.text), NOTICE_RESERVE_MAX) : 0

  // Width of the must-keep left segments (indicator + model + context). They
  // are pinned (never shrink) and reserved so the cwd/branch on the right
  // yields first. The busy face width depends on the active /statusbar indicator style
  // (kaomoji is wide + verb; unicode is a bare 1-col spinner). When a notice
  // occupies the slot it reserves only `noticeReserve` (it shrinks/truncates).
  const showStatus = !busy && status !== 'ready'

  const showPromptElapsed = ok('prompt_elapsed')

  const slotWidth = busy
    ? busyIndicatorWidth(indicatorStyle, showPromptElapsed && turnStartedAt != null)
    : showNotice
      ? noticeReserve
      : showStatus
        ? stringWidth(status)
        : 0

  const essentialWidth = stringWidth('─ ') + batteryWidth + slotWidth + stringWidth(' │ ') + stringWidth(modelText)

  const rightLabel = sessionTitle && ok('title') ? ` ${sessionTitle} ` : cwdLabel
  const { leftWidth, rightWidth, separatorWidth } = statusRuleWidths(cols, rightLabel, essentialWidth)

  // Whole-segment progressive disclosure for the tail: a segment renders only
  // if it fits in the space left after the pinned essentials, evaluated in
  // descending priority order — bar, duration, compressions, voice, session
  // count, bg, cost. Lower-priority segments drop first and nothing truncates
  // mid-segment, so status/model/context are never crushed.
  const SEP = stringWidth(' │ ')
  let tailBudget = Math.max(0, leftWidth - essentialWidth)

  const fits = (w: number) => {
    if (tailBudget >= w) {
      tailBudget -= w

      return true
    }

    return false
  }

  const sessionCountText = liveSessionCount > 0 ? statusSessionCountLabel(liveSessionCount) : ''
  const compressions = typeof usage.compressions === 'number' ? usage.compressions : 0

  // Dev-only readout (HERMES_DEV_CREDITS). The server omits the key entirely unless the
  // flag is on, so this segment self-hides for normal users. micros→cents is allowed money
  // math (display formatting) — never parseFloat a *_usd. Signed: a mid-session top-up that
  // raises remaining nets a negative Δ (honest).
  const devCreditsText =
    typeof usage.dev_credits_spent_micros === 'number'
      ? `Δ ${(usage.dev_credits_spent_micros / 10000).toFixed(1)}¢`
      : ''

  // Context and quota usage render in the dedicated capacity row below, so
  // this primary status row only budgets upstream's duration segment.
  const showDuration = segs.duration && ok('duration') && !!sessionStartedAt && fits(SEP + MAX_DURATION_WIDTH)

  const pause = pauseSegments({ busy, fits, lastTurnEndedAt, ok, segs, t, warmUntil: usage.cache_warm_until })

  const showCompressions =
    segs.compressions &&
    ok('compressions') &&
    compressions > 0 &&
    fits(SEP + stringWidth(T.status.compressions(compressions)))

  // Cache-hit % + rolling latency / tokens-per-sec — mirrored from the classic
  // CLI bar (PR #98250). The server omits the keys when no data exists (zero
  // cache reads, Codex app-server with no latency), so these self-hide.
  const cacheHitText = typeof usage.cache_hit_pct === 'number' ? `◎ ${usage.cache_hit_pct}%` : ''
  const showCacheHit = segs.cacheHit && ok('cache_hit') && !!cacheHitText && fits(SEP + stringWidth(cacheHitText))
  const latencyText = typeof usage.avg_latency_s === 'number' ? `◷ ${usage.avg_latency_s.toFixed(1)}s` : ''
  const showLatency = segs.latency && ok('latency') && !!latencyText && fits(SEP + stringWidth(latencyText))
  const tpsText = typeof usage.avg_tps === 'number' ? `↑ ${Math.round(usage.avg_tps)} t/s` : ''
  const showTps = segs.tps && ok('tps') && !!tpsText && fits(SEP + stringWidth(tpsText))

  const showVoice = segs.voice && ok('voice') && !!voiceLabel && fits(SEP + stringWidth(voiceLabel))
  const showSessionCount = !!sessionCountText && fits(SEP + stringWidth(sessionCountText))
  const showBg = segs.bg && ok('bg_tasks') && bgCount > 0 && fits(SEP + stringWidth(T.status.bgTasks(bgCount)))
  const subagentCount = typeof usage.active_subagents === 'number' ? usage.active_subagents : 0

  const showSubagents =
    segs.subagents && ok('bg_subagents') && subagentCount > 0 && fits(SEP + stringWidth(`⛓ ${subagentCount}`))

  // Parked-background reassurance: a top-level delegate_task runs in the
  // background, so the turn ends (idle) while the subagent keeps working and its
  // result re-enters as a fresh turn later. When idle with work still in flight,
  // spell out that the agent resumes on its own — no spinner, nothing to poll.
  // Width-budgeted like every tail segment, so it drops first on a tight
  // terminal where ⛓ already carries the signal.
  const resumeHintText =
    subagentCount === 1 ? T.status.resumesWhenSubagentFinishes : T.status.resumesWhenSubagentsFinish(subagentCount)

  const showResumeHint = !busy && subagentCount > 0 && fits(SEP + stringWidth(resumeHintText))
  // Dev-gated readout (HERMES_DEV_CREDITS), lowest priority,
  // so it consumes tail budget LAST and drops first on a narrow terminal.
  const showDevCredits = !!devCreditsText && fits(SEP + stringWidth(devCreditsText))

  // Focus-view badge. Pinned (not tail-budgeted) on purpose: the whole point of
  // the indicator is that the user can never be in reduced-output mode without
  // seeing it, so it must not drop off a narrow terminal.
  const showFocus = !!focusView

  const quotaGroups = expandAccountGroups(accountUsageGroups(usage))

  const activeAccount = usage.account_usage_active_account ?? null

  // The session's own account (matched on fingerprint, D29) owns the prime cell next to ctx; the
  // remaining rows keep the wire order, so an active pool's other accounts sit at its position.
  const activeQuotaGroup = usage.account_usage_active
    ? (quotaGroups.find(
        group =>
          group.provider === usage.account_usage_active &&
          (!activeAccount || group.quotaAccount?.fingerprint === activeAccount)
      ) ??
      quotaGroups.find(group => group.provider === usage.account_usage_active) ??
      null)
    : null

  const primaryQuotaGroups = activeQuotaGroup ? [activeQuotaGroup] : quotaGroups

  // The active pool's own account keeps the row next to ctx; its REMAINING accounts follow every
  // other provider, so the second row stays "other providers first" and a pool never pushes an
  // unrelated provider out of its place.
  // Wire order comes from the backend (LABEL_ORDER), so the pool's remaining accounts sit wherever
  // the provider itself sits - nothing here reorders them.
  const secondaryQuotaGroups = activeQuotaGroup ? quotaGroups.filter(group => group !== activeQuotaGroup) : []

  const quotaWindows = quotaGroups.length ? [] : (usage.account_usage?.windows ?? [])
  const capacityPrefix = ctxLabel ? `─ ctx ${ctxLabel}` : quotaGroups.length || quotaWindows.length ? '─ usage' : ''
  const showCapacityRow = !!capacityPrefix
  const showSecondaryCapacityRow = secondaryQuotaGroups.length > 0
  // 2×2 table: [ctx | active provider] over [first other provider | remaining others].
  // Both rows share a fixed-width label gutter and one left-column width, so the
  // `│` column divider and each cell's content start line up vertically.
  const capacityWidth = cols > 0 ? Math.floor(cols) : 9999
  const ctxRowLabel = `${'─ ctx'.padEnd(CAPACITY_LABEL_WIDTH)} `
  const otherRowLabel = `${'─ other'.padEnd(CAPACITY_LABEL_WIDTH)} `
  const tableContextBar = bar && pct != null ? `  ${bar} ${contextMark}${pct}%` : ''
  const ctxCellWidth = stringWidth(`${ctxRowLabel}${ctxLabel}${tableContextBar}`)
  const now = Date.now()

  const otherLeadCell = secondaryQuotaGroups[0]
    ? layoutQuotaGroups(
        [secondaryQuotaGroups[0]],
        Math.max(0, capacityWidth - stringWidth(otherRowLabel)),
        t,
        now,
        null,
        false
      ).map((segment, index) => (index === 0 ? { ...segment, text: segment.text.trimStart() } : segment))
    : []

  const otherCellWidth = otherLeadCell.reduce(
    (sum, segment) => sum + stringWidth(segment.text),
    stringWidth(otherRowLabel)
  )
  // One space of breathing room between the widest left cell and the divider.
  const tableLeftWidth = Math.max(ctxCellWidth, otherCellWidth) + 1
  const tableRightBudget = Math.max(0, capacityWidth - tableLeftWidth - stringWidth('│'))

  const activeTableQuota = activeQuotaGroup
    ? layoutQuotaGroups([activeQuotaGroup], tableRightBudget, t, now, activeQuotaGroup.provider, false)
    : []

  const remainingOtherQuota = layoutQuotaGroups(secondaryQuotaGroups.slice(1), tableRightBudget, t, now, null, false)

  // The table's right column is far narrower than a single full-width row, and which group happens
  // to lead the left column changes that budget. So the table may engage only when it shows at
  // least the window numbers the single-row fallback would show at the same terminal width:
  // otherwise the fallback keeps the session's numbers visible and the aligned look must lose (D43).
  const fallbackActiveQuota = activeQuotaGroup
    ? layoutQuotaGroups(
        [activeQuotaGroup],
        // The fallback row pays its own prefix: the context label, the bar it can still fit and
        // the separator. Probing at the raw width is therefore an upper bound of that budget, so
        // this guard can only close the table - never miss a case where it would hide numbers.
        capacityWidth,
        t,
        now,
        activeQuotaGroup.provider,
        false
      )
    : []

  // Each rendered window contributes exactly one `NN%` piece; the state badge and the freshness
  // marker carry none, so counting them counts the windows.
  const windowNumbers = (segments: QuotaSegment[]) =>
    segments.reduce((sum, segment) => sum + (segment.text.match(/%/g)?.length ?? 0), 0)

  const useCapacityTable =
    !!ctxLabel &&
    !!activeQuotaGroup &&
    otherLeadCell.length > 0 &&
    activeTableQuota.length > 0 &&
    windowNumbers(activeTableQuota) >= windowNumbers(fallbackActiveQuota)

  const handleSessionCountClick = (event: { stopImmediatePropagation?: () => void }) => {
    event.stopImmediatePropagation?.()
    onSessionCountClick?.()
  }

  const sessionCountNode = onSessionCountClick ? (
    <Box flexShrink={0} onClick={handleSessionCountClick}>
      <Text color={t.color.accent}> │ {sessionCountText}</Text>
    </Box>
  ) : (
    <Text color={t.color.muted}> │ {sessionCountText}</Text>
  )

  const statusRow = (
    <Box height={1}>
      <Box flexDirection="row" flexShrink={1} overflow="hidden" width={leftWidth}>
        {/* Leading pinned chrome: border + busy face / idle status. When a
            notice occupies the slot the status text is dropped — the notice
            renders as a separate shrinkable box below so a long notice
            ellipsizes instead of crushing model │ ctx (R3-M7). */}
        <Box flexDirection="row" flexShrink={0}>
          <Text color={t.color.border}>{'─ '}</Text>
          {showBattery ? (
            <Text color={batteryColorVal}>
              {batteryText}
              <Text color={t.color.muted}>{' │ '}</Text>
            </Text>
          ) : null}
          {busy ? (
            <FaceTicker
              color={statusColor}
              startedAt={showPromptElapsed ? turnStartedAt : null}
              style={indicatorStyle}
              verbOverride={compacting ? T.status.compacting : undefined}
            />
          ) : showNotice || !showStatus ? null : (
            <Text color={statusColor} wrap="truncate-end">
              {displayStatus(status)}
            </Text>
          )}
        </Box>
        {/* Notice slot — the only shrinkable left element (R3-M7). Sits in a
            flexShrink={1} box with truncate-end so it yields/ellipsizes
            before the pinned model │ ctx box ever clips. */}
        {showNotice ? (
          <Box flexDirection="row" flexShrink={1} overflow="hidden">
            <Text color={noticeColor(notice!.level, t)} wrap="truncate-end">
              {notice!.text}
            </Text>
          </Box>
        ) : null}
        {/* Pinned essentials — model + context never shrink, always visible. */}
        <Box flexDirection="row" flexShrink={0}>
          {DEV_CREDITS_MODE ? (
            <Text color={t.color.warn} wrap="truncate-end">
              {T.status.devCredits}
            </Text>
          ) : null}
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            {modelText}
          </Text>
        </Box>
        {showFocus ? (
          <Box flexDirection="row" flexShrink={0}>
            <Text color={t.color.muted}>{' │ '}</Text>
            <Text color={t.color.warn}>◉ focus</Text>
          </Box>
        ) : null}
        {showDuration ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            <SessionDuration startedAt={sessionStartedAt!} />
          </Text>
        ) : null}
        {pause}
        {showCompressions ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            <Text color={compressions >= 10 ? t.color.error : compressions >= 5 ? t.color.warn : t.color.muted}>
              {T.status.compressions(compressions)}
            </Text>
          </Text>
        ) : null}
        {showCacheHit ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            <Text
              color={
                usage.cache_hit_pct! >= 70
                  ? t.color.statusGood
                  : usage.cache_hit_pct! >= 40
                    ? t.color.statusWarn
                    : t.color.muted
              }
            >
              {cacheHitText}
            </Text>
          </Text>
        ) : null}
        {showLatency ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            {latencyText}
          </Text>
        ) : null}
        {showTps ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            {tpsText}
          </Text>
        ) : null}
        {showVoice ? (
          <Text
            color={
              voiceLabel!.startsWith('●') ? t.color.error : voiceLabel!.startsWith('◉') ? t.color.warn : t.color.muted
            }
            wrap="truncate-end"
          >
            {' │ '}
            {voiceLabel}
          </Text>
        ) : null}
        {showSessionCount ? sessionCountNode : null}
        {showBg ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}
            {T.status.bgTasks(bgCount)}
          </Text>
        ) : null}
        {showSubagents ? (
          <Text color={t.color.muted} wrap="truncate-end">
            {' │ '}⛓ {subagentCount}
          </Text>
        ) : null}
        {showResumeHint ? (
          <Text color={t.color.muted} dim wrap="truncate-end">
            {' │ '}
            {resumeHintText}
          </Text>
        ) : null}
        {showDevCredits ? (
          <Text color={t.color.accent} wrap="truncate-end">
            {' │ '}
            {devCreditsText}
          </Text>
        ) : null}
        {/* SpawnHud isn't part of the tail budget (its width is dynamic), so it
            renders last — any overflow truncates the HUD itself rather than the
            budgeted segments before it. It self-hides when no delegation runs. */}
        <SpawnHud t={t} />
      </Box>

      {rightWidth > 0 ? (
        <>
          <Text color={t.color.border}>{separatorWidth >= 3 ? ' ─ ' : ' '}</Text>
          <Box flexShrink={0} width={rightWidth}>
            <Text bold={!!sessionTitle} color={sessionTitle ? t.color.accent : t.color.label} wrap="truncate-end">
              {rightLabel}
            </Text>
          </Box>
        </>
      ) : null}
    </Box>
  )

  const capacityRow = showCapacityRow ? (
    useCapacityTable ? (
      <CapacityTableRow
        left={
          <>
            <Text color={t.color.muted}>{`${ctxRowLabel}${ctxLabel}`}</Text>
            {tableContextBar ? <Text color={barColor}>{tableContextBar}</Text> : null}
          </>
        }
        leftContentWidth={ctxCellWidth}
        leftWidth={tableLeftWidth}
        rightQuota={activeTableQuota}
        t={t}
      />
    ) : (
      <CapacityRow
        activeProvider={usage.account_usage_active}
        bar={bar}
        barColor={barColor}
        cols={cols}
        contextMark={contextMark}
        ctxLabel={ctxLabel}
        pct={pct}
        quotaGroups={primaryQuotaGroups}
        quotaWindows={quotaWindows}
        t={t}
      />
    )
  ) : null

  const secondaryCapacityRow = showSecondaryCapacityRow ? (
    useCapacityTable ? (
      <CapacityTableRow
        left={
          <>
            <Text color={t.color.muted}>{otherRowLabel}</Text>
            {quotaTextNodes(otherLeadCell)}
          </>
        }
        leftContentWidth={otherCellWidth}
        leftWidth={tableLeftWidth}
        rightQuota={remainingOtherQuota}
        t={t}
      />
    ) : (
      <CapacityRow
        activeProvider={null}
        barColor={barColor}
        cols={cols}
        ctxLabel=""
        quotaGroups={secondaryQuotaGroups}
        quotaWindows={[]}
        t={t}
      />
    )
  ) : null

  return (
    <>
      {statusRow}
      {capacityRow}
      {secondaryCapacityRow}
    </>
  )
}

export function FloatBox({ children, color }: { children: ReactNode; color: string }) {
  return (
    <Box
      alignSelf="flex-start"
      borderColor={color}
      borderStyle="double"
      flexDirection="column"
      marginTop={1}
      opaque
      paddingX={1}
    >
      {children}
    </Box>
  )
}

export function StickyPromptTracker({ messages, offsets, scrollRef, onChange }: StickyPromptTrackerProps) {
  const { atBottom, bottom, top } = useViewportSnapshot(scrollRef)
  const text = stickyPromptFromViewport(messages, offsets, top, bottom, atBottom)

  useEffect(() => onChange(text), [onChange, text])

  return null
}

export function TranscriptScrollbar({ scrollRef, t }: TranscriptScrollbarProps) {
  const [hover, setHover] = useState(false)
  const [grab, setGrab] = useState<number | null>(null)
  const grabRef = useRef<number | null>(null)
  const { scrollHeight: total, top: pos, viewportHeight: vp } = useScrollbarSnapshot(scrollRef)

  if (!vp) {
    return <Box width={1} />
  }

  const s = scrollRef.current
  const scrollable = total > vp
  const thumb = scrollable ? Math.max(1, Math.round((vp * vp) / total)) : vp
  const travel = Math.max(1, vp - thumb)
  const thumbTop = scrollable ? Math.round((pos / Math.max(1, total - vp)) * travel) : 0
  const { thumb: thumbColor, track: trackColor } = scrollbarColors(t, hover, grab !== null)

  const jump = (row: number, offset: number) => {
    if (!s || !scrollable) {
      return
    }

    s.scrollTo(Math.round((Math.max(0, Math.min(travel, row - offset)) / travel) * Math.max(0, total - vp)))
  }

  return (
    <Box
      flexDirection="column"
      onMouseDown={(e: { localRow?: number }) => {
        const row = Math.max(0, Math.min(vp - 1, e.localRow ?? 0))
        const off = row >= thumbTop && row < thumbTop + thumb ? row - thumbTop : Math.floor(thumb / 2)

        grabRef.current = off
        setGrab(off)
        jump(row, off)
      }}
      onMouseDrag={(e: { localRow?: number }) =>
        jump(Math.max(0, Math.min(vp - 1, e.localRow ?? 0)), grabRef.current ?? Math.floor(thumb / 2))
      }
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseUp={() => {
        grabRef.current = null
        setGrab(null)
      }}
      width={1}
    >
      {/* Nothing to scroll → draw nothing (the width={1} Box still reserves
          the column). Drawn-blank cells composite to a black bar on
          transparent terminals — same class as the removed opaque fills. */}
      {!scrollable ? null : (
        <>
          {thumbTop > 0 ? (
            <Text color={trackColor}>{`${'│\n'.repeat(Math.max(0, thumbTop - 1))}${thumbTop > 0 ? '│' : ''}`}</Text>
          ) : null}
          {thumb > 0 ? (
            <Text color={thumbColor}>{`${'┃\n'.repeat(Math.max(0, thumb - 1))}${thumb > 0 ? '┃' : ''}`}</Text>
          ) : null}
          {vp - thumbTop - thumb > 0 ? (
            <Text
              color={trackColor}
            >{`${'│\n'.repeat(Math.max(0, vp - thumbTop - thumb - 1))}${vp - thumbTop - thumb > 0 ? '│' : ''}`}</Text>
          ) : null}
        </>
      )}
    </Box>
  )
}

interface StatusRuleProps {
  battery?: BatteryInfo | null
  // Focus view (/verbose focus) badge — display-only reduced-output indicator.
  focusView?: boolean
  bgCount: number
  lastTurnEndedAt?: null | number
  liveSessionCount: number
  busy: boolean
  // Context compaction in progress — FaceTicker freezes on "compacting".
  compacting?: boolean
  cols: number
  cwdLabel: string
  model: string
  modelFast?: boolean
  modelReasoningEffort?: string
  modelReasoningEffortWire?: string
  indicatorStyle?: IndicatorStyle
  notice?: Notice | null
  sessionStartedAt?: null | number
  sessionTitle?: string
  status: string
  // display.status_bar.fields — segment visibility filter shared with the
  // classic CLI bar. null = defaults (everything shows).
  statusBarFields?: null | ReadonlySet<string>
  statusColor: string
  t: Theme
  turnStartedAt?: null | number
  usage: Usage
  voiceLabel?: string
  onSessionCountClick?: () => void
}

interface StickyPromptTrackerProps {
  messages: readonly Msg[]
  offsets: ArrayLike<number>
  onChange: (text: string) => void
  scrollRef: RefObject<ScrollBoxHandle | null>
}

interface TranscriptScrollbarProps {
  scrollRef: RefObject<ScrollBoxHandle | null>
  t: Theme
}
