// Pure logic for the glucose app: parsing, 5-min grid, statistics, AGP, grouping, events, patterns.
// Time is "wall-clock minutes": Date.UTC of the device's local time / 60000, so DST and travel never shift 08:00.

export const STEP = 5 // grid step in minutes
export const MAX_GAP = 30 // longest gap between readings that gets interpolated

// Column names in English (schema) and Slovak (LibreView SK export); matched trimmed and case-insensitive.
const COLUMNS = {
  device: ['Device', 'Pomôcka'],
  time: ['Device Timestamp', 'Časová pečiatka pomôcky'],
  type: ['Record Type', 'Typ záznamu'],
  hist: ['Historic Glucose mg/dL', 'Historická glukóza mg/dl'],
  scan: ['Scan Glucose mg/dL', 'Sken glukózy mg/dl'],
  rapid: ['Rapid-Acting Insulin (units)', 'Inzulín s rýchlym nástupom účinku (jednotky)'],
  long: ['Long-Acting Insulin Value (units)', 'Long-Acting Insulin (units)', 'Dlhodobo pôsobiaci inzulín (jednotky)'],
  food: ['Non-numeric Food', 'Nenumerické jedlo'],
  carbs: ['Carbohydrates (grams)', 'Sacharidy (gramy)'],
  notes: ['Notes', 'Poznámky'],
}
const REQUIRED = ['time', 'type']

const norm = (s) => String(s ?? '').trim().toLowerCase()
const num = (s) => {
  const v = parseFloat(String(s ?? '').replace(',', '.'))
  return Number.isFinite(v) ? v : null
}

export function parseTime(s) {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})/.exec(String(s).trim())
  return m ? Date.UTC(+m[3], m[2] - 1, +m[1], +m[4], +m[5]) / 60000 : null
}

// rows: array of arrays (PapaParse with header:false). Returns compact records {t, k, v?, s?}
// k: h = historic, s = scan, r = rapid insulin, l = long insulin, f = food, n = note.
export function parseRows(rows) {
  const want = Object.fromEntries(Object.entries(COLUMNS).map(([k, names]) => [k, names.map(norm)]))
  // LibreView sometimes puts a metadata line above the header: look for it in the first rows.
  let hi = -1, col = {}
  for (let i = 0; i < Math.min(rows.length, 5) && hi < 0; i++) {
    const h = rows[i].map(norm)
    col = Object.fromEntries(Object.entries(want).map(([k, names]) => [k, h.findIndex((c) => names.includes(c))]))
    if (REQUIRED.every((k) => col[k] >= 0)) hi = i
  }
  if (hi < 0) throw new Error(`Not a FreeStyle Libre export: no "${COLUMNS.time[0]}" and "${COLUMNS.type[0]}" columns found.`)
  const out = []
  let skipped = 0
  for (const row of rows.slice(hi + 1)) {
    if (row.length < 2) continue
    const t = parseTime(row[col.time])
    const type = num(row[col.type])
    const get = (k) => (col[k] >= 0 ? row[col[k]] : undefined)
    if (t == null) { skipped++; continue }
    if (type === 0 || type === 1) {
      const v = num(get(type === 0 ? 'hist' : 'scan'))
      if (v != null) out.push({ t, k: type === 0 ? 'h' : 's', v })
      else skipped++
    } else if (type === 4) {
      const r = num(get('rapid')), l = num(get('long'))
      if (r != null) out.push({ t, k: 'r', v: r })
      if (l != null) out.push({ t, k: 'l', v: l })
    } else if (type === 5) {
      const c = num(get('carbs'))
      if (c != null || num(get('food')) != null) out.push({ t, k: 'f', v: c })
    } else if (type === 6) {
      const s = String(get('notes') ?? '').trim()
      if (s) out.push({ t, k: 'n', s })
    }
  }
  return { records: out, skipped }
}

// Merge record lists, dropping exact duplicates (overlapping exports), sorted by time.
export function merge(...lists) {
  const map = new Map()
  for (const r of lists.flat()) map.set(`${r.t}|${r.k}|${r.v ?? ''}|${r.s ?? ''}`, r)
  return [...map.values()].sort((a, b) => a.t - b.t)
}

// Historic + scan readings as one continuous curve, linearly interpolated onto a 5-min grid.
// Gaps longer than MAX_GAP stay empty; an isolated reading lands on its nearest grid point.
export function grid(records) {
  const pts = records.filter((r) => r.k === 'h' || r.k === 's')
  const g = new Map()
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[i + 1]
    if (b && b.t - a.t <= MAX_GAP && b.t > a.t) {
      for (let x = Math.ceil(a.t / STEP) * STEP; x <= b.t; x += STEP)
        if (!g.has(x)) g.set(x, a.v + ((b.v - a.v) * (x - a.t)) / (b.t - a.t))
    }
    const near = Math.round(a.t / STEP) * STEP
    if (!g.has(near)) g.set(near, a.v)
  }
  const t = [...g.keys()].sort((a, b) => a - b)
  return { t, v: t.map((x) => g.get(x)) }
}

// Index of the first grid point with time >= x.
export function lowerBound(arr, x) {
  let lo = 0, hi = arr.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m }
  return lo
}

export const dayOf = (t) => Math.floor(t / 1440) // day number (wall clock)
export const isoDay = (d) => new Date(d * 86400000).toISOString().slice(0, 10)
export const dayFromIso = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / 86400000)
export const fmtTime = (t) => new Date(t * 60000).toISOString().slice(11, 16)

export const DEFAULT_LIMITS = { veryLow: 54, low: 70, high: 180, veryHigh: 250 }

export function quantile(sorted, p) {
  if (!sorted.length) return null
  const i = (sorted.length - 1) * p, lo = Math.floor(i)
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo)
}

// Stats over grid values (each value = 5 minutes, so shares are shares of time).
export function stats(values, L = DEFAULT_LIMITS) {
  const n = values.length
  if (!n) return null
  let sum = 0, sq = 0
  const tir = [0, 0, 0, 0, 0] // very low, low, in range, high, very high
  for (const v of values) {
    sum += v; sq += v * v
    tir[v < L.veryLow ? 0 : v < L.low ? 1 : v <= L.high ? 2 : v <= L.veryHigh ? 3 : 4]++
  }
  const mean = sum / n, sd = Math.sqrt(Math.max(0, sq / n - mean * mean))
  return { n, hours: (n * STEP) / 60, mean, sd, cv: (sd / mean) * 100, gmi: 3.31 + 0.02392 * mean, tir: tir.map((c) => c / n) }
}

// AGP: percentiles per time-of-day bin, then a circular moving average to smooth the bands.
export const AGP_P = [0.05, 0.25, 0.5, 0.75, 0.95]
export function agp(points, binMin = 15, smooth = 2) {
  const bins = 1440 / binMin
  const b = Array.from({ length: bins }, () => [])
  for (const [t, v] of points) b[Math.floor((((t % 1440) + 1440) % 1440) / binMin)].push(v)
  const raw = b.map((vs) => (vs.sort((x, y) => x - y), AGP_P.map((p) => quantile(vs, p))))
  return raw.map((_, i) => AGP_P.map((_, j) => {
    let s = 0, c = 0
    for (let k = -smooth; k <= smooth; k++) {
      const v = raw[(i + k + bins) % bins][j]
      if (v != null) { s += v; c++ }
    }
    return c ? s / c : null
  }))
}

// Case- and diacritics-insensitive; "," separates alternatives.
export const fold = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
export function matcher(query) {
  const terms = fold(query).split(',').map((s) => s.trim()).filter(Boolean)
  return terms.length ? (text) => { const f = fold(text); return terms.some((t) => f.includes(t)) } : null
}

// Cycle start days from notes matching keywords; matches within 10 days of a start belong to it.
export function detectCycles(records, keywords) {
  const m = matcher(keywords)
  if (!m) return []
  const starts = []
  for (const r of records) if (r.k === 'n' && m(r.s)) {
    const d = dayOf(r.t)
    if (!starts.length || d - starts.at(-1) > 10) starts.push(d)
  }
  return starts
}

// Phase of a day given sorted cycle start days. Luteal phase is counted back 14 days from the next start.
export const PHASES = ['Menstrual', 'Follicular', 'Ovulation', 'Luteal']
export function cyclePhase(day, starts) {
  const i = lowerBound(starts, day + 1) - 1
  if (i < 0) return null
  const cd = day - starts[i] + 1
  const len = starts[i + 1] ? starts[i + 1] - starts[i] : 28
  if (cd > Math.max(len, 45)) return null
  const ov = len - 14
  return cd <= 5 ? 0 : cd < ov - 1 ? 1 : cd <= ov + 1 ? 2 : 3
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const dow = (d) => (d + 3) % 7 // day 0 = 1970-01-01, a Thursday
export const SPLITS = { none: 'None', week: 'Week', month: 'Month', weekend: 'Weekday / weekend', dow: 'Day of week', cycle: 'Cycle phase', note: 'Days with / without note match' }

// Key + label + sort order of a day for a split mode.
export function splitKey(day, mode, ctx = {}) {
  switch (mode) {
    case 'week': { const mon = day - dow(day); return [mon, `Week of ${isoDay(mon)}`] }
    case 'month': { const s = isoDay(day).slice(0, 7); return [s, s] }
    case 'weekend': return dow(day) >= 5 ? [1, 'Weekend'] : [0, 'Weekday']
    case 'dow': return [dow(day), DOW[dow(day)]]
    case 'cycle': { const p = cyclePhase(day, ctx.starts ?? []); return p == null ? null : [p, PHASES[p]] }
    case 'note': return ctx.noteDays?.has(day) ? [0, 'With note match'] : [1, 'Without']
    default: return [0, 'All days']
  }
}

// Split grid points of the given days into groups: [{key, label, days:Set, points:[[t,v]]}], sorted.
export function groupPoints(g, days, mode, ctx) {
  const groups = new Map()
  const dayGroup = new Map()
  for (const d of days) {
    const k = splitKey(d, mode, ctx)
    if (!k) continue
    if (!groups.has(k[0])) groups.set(k[0], { key: k[0], label: k[1], days: new Set(), points: [] })
    groups.get(k[0]).days.add(d)
    dayGroup.set(d, groups.get(k[0]))
  }
  for (let i = 0; i < g.t.length; i++) dayGroup.get(dayOf(g.t[i]))?.points.push([g.t[i], g.v[i]])
  return [...groups.values()].filter((x) => x.points.length).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// Glucose around each event: offsets from -before to +after minutes on the grid (null where missing).
export function windows(g, events, before = 60, after = 240) {
  return events.map((e) => {
    const t0 = Math.round(e.t / STEP) * STEP
    const vals = []
    let i = lowerBound(g.t, t0 - before)
    for (let x = t0 - before; x <= t0 + after; x += STEP) {
      while (i < g.t.length && g.t[i] < x) i++
      vals.push(g.t[i] === x ? g.v[i] : null)
    }
    const base = vals[before / STEP]
    let peak = null, peakAt = null
    vals.forEach((v, j) => { if (j >= before / STEP && v != null && (peak == null || v > peak)) { peak = v; peakAt = j * STEP - before } })
    return { event: e, vals, base, peak, peakAt, rise: base != null && peak != null ? peak - base : null }
  })
}

export function medianCurve(wins) {
  if (!wins.length) return []
  return wins[0].vals.map((_, j) => quantile(wins.map((w) => w.vals[j]).filter((v) => v != null).sort((a, b) => a - b), 0.5))
}

// Time-of-day blocks for pattern flags.
export const BLOCKS = [['Overnight', 0, 360], ['Morning', 360, 720], ['Afternoon', 720, 1080], ['Evening', 1080, 1440]]
const HINT = {
  low0: 'Recurring overnight lows are often discussed with a doctor as a basal (long-acting) dose or bedtime snack question.',
  low: 'Recurring lows at this time are often discussed as a meal-bolus size, timing or activity question.',
  high0: 'Recurring overnight highs are often discussed as a basal dose or late-meal question.',
  high: 'Recurring highs at this time are often discussed as a meal-bolus size or pre-bolus timing question.',
}

// Descriptive pattern flags over grid points of the selected days. Never dose advice.
export function patterns(points, L = DEFAULT_LIMITS) {
  const flags = []
  const s = stats(points.map((p) => p[1]), L)
  if (!s) return flags
  const pct = (x) => `${Math.round(x * 100)}%`
  if (s.tir[0] + s.tir[1] > 0.04) flags.push({ level: 'serious', text: `Time below ${L.low}: ${pct(s.tir[0] + s.tir[1])} (consensus target < 4%).` })
  if (s.tir[0] > 0.01) flags.push({ level: 'critical', text: `Time below ${L.veryLow}: ${pct(s.tir[0])} (consensus target < 1%).` })
  if (s.tir[2] < 0.7) flags.push({ level: 'warning', text: `Time in range ${pct(s.tir[2])} (consensus target > 70%).` })
  if (s.cv > 36) flags.push({ level: 'warning', text: `Glucose variability CV ${s.cv.toFixed(0)}% (target ≤ 36%).` })
  BLOCKS.forEach(([name, from, to], bi) => {
    const days = new Map() // day -> [lowMinutes, highMinutes, total]
    for (const [t, v] of points) {
      const m = ((t % 1440) + 1440) % 1440
      if (m < from || m >= to) continue
      const d = days.get(dayOf(t)) ?? days.set(dayOf(t), [0, 0, 0]).get(dayOf(t))
      if (v < L.low) d[0] += STEP
      if (v > L.high) d[1] += STEP
      d[2] += STEP
    }
    const n = [...days.values()].filter((d) => d[2] >= 60).length
    if (n < 3) return
    const lowDays = [...days.values()].filter((d) => d[0] >= 15).length
    const highDays = [...days.values()].filter((d) => d[1] >= 60).length
    const span = `${fmtTime(from)}–${fmtTime(to % 1440)}`
    if (lowDays >= 3 && lowDays / n >= 0.2)
      flags.push({ level: 'serious', text: `${name} lows (${span}): below ${L.low} for 15+ min on ${lowDays} of ${n} days.`, hint: bi ? HINT.low : HINT.low0 })
    if (highDays >= 3 && highDays / n >= 0.3)
      flags.push({ level: 'warning', text: `${name} highs (${span}): above ${L.high} for 1+ h on ${highDays} of ${n} days.`, hint: bi ? HINT.high : HINT.high0 })
  })
  return flags
}

// Observed carb ratios: rapid insulin within 15 min of a carb entry, outcome 3 h later in range.
export function carbRatios(records, g, L = DEFAULT_LIMITS) {
  const insulin = records.filter((r) => r.k === 'r' && r.v > 0)
  const out = []
  for (const f of records) {
    if (f.k !== 'f' || !(f.v > 0)) continue
    const dose = insulin.filter((r) => Math.abs(r.t - f.t) <= 15).reduce((a, r) => a + r.v, 0)
    if (!dose) continue
    const i = lowerBound(g.t, Math.round((f.t + 180) / STEP) * STEP)
    const after = Math.abs((g.t[i] ?? Infinity) - (f.t + 180)) <= STEP ? g.v[i] : null
    out.push({ t: f.t, carbs: f.v, dose, ratio: f.v / dose, after, inRange: after != null && after >= L.low && after <= L.high })
  }
  return out
}
