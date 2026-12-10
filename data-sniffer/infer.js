// Shape inference: accumulate stats over parsed values, then build a JSON Schema.
// No DOM or globals here so `node infer.test.mjs` can run it.

// distinct values tracked per field; beyond this, value stats are a sample. A cap only so a huge column of unique text cannot exhaust memory
export const MAX_VALUES = 1_000_000
const MAX_MASKS = 200
const ENUM_MAX = 10
const PATTERN_COVERAGE = 0.95
const MIN_PATTERN_SAMPLES = 5 // a regex from fewer strings just fingerprints them

export const FORMATS = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  'date-time': /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i,
  date: /^\d{4}-\d\d-\d\d$/,
  time: /^\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/i,
  ipv4: /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/,
  uri: /^[a-z][a-z0-9+.-]*:\/\/\S+$/i,
  // shortcut: only "+"-prefixed numbers, national formats need a country; add libphonenumber-js if that matters
  phone: /^\+(?:[\s().-]*\d){7,15}$/,
}

const detectFormat = (s) => (s.length > 2048 ? undefined : Object.keys(FORMATS).find((f) => FORMATS[f].test(s)))

/** CSV cells and XML text are always strings; turn the obvious ones into JSON scalars. */
export function coerce(s) {
  if (s === '') return null
  if (s === 'true' || s === 'false') return s === 'true'
  // leading zeros (zip codes) and >15 digits (ids) stay strings
  if (s.length <= 15 && /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return Number(s)
  return s
}

/** XML element -> plain value: attributes as "@name", child elements as arrays keyed by tag. */
export function fromXml(el) {
  const text = el.children.length ? '' : el.textContent.trim() // shortcut: text mixed with child elements is ignored
  if (!el.attributes.length && !el.children.length) return coerce(text)
  const o = Object.create(null)
  for (const a of el.attributes) o['@' + a.name] = coerce(a.value)
  for (const c of el.children) (o[c.tagName] ??= []).push(fromXml(c))
  if (text) o['#text'] = coerce(text)
  return o
}

export const newNode = () => ({
  count: 0, nulls: 0, strings: 0, ints: 0, floats: 0, bools: 0, objects: 0, arrays: 0,
  values: new Map(), overflow: false, formats: {}, masks: new Map(), coarse: new Map(),
  props: new Map(), items: null, nums: [],
})

/** `splits` maps an object's path to the field that discriminates its variants; each variant gets its own stats. */
export function add(node, v, splits, path = '') {
  node.count++
  if (v === null || v === undefined) node.nulls++
  else if (typeof v === 'string') addString(node, v)
  else if (typeof v === 'number') {
    Number.isInteger(v) ? node.ints++ : node.floats++
    node.nums.push(v) // shortcut: every number is kept for exact quartiles (8 bytes each), sample if files get huge
  }
  else if (typeof v === 'boolean') node.bools++
  else if (Array.isArray(v)) {
    node.arrays++
    node.items ??= newNode()
    for (const x of v) add(node.items, x, splits, path + '[]')
  } else {
    node.objects++
    let target = node
    const key = splits?.[path]
    if (key !== undefined) {
      const val = typeof v[key] === 'object' ? null : (v[key] ?? null) // objects without the field form one variant
      node.splitKey = key
      node.variants ??= new Map()
      if (!node.variants.has(val)) node.variants.set(val, { objects: 0, props: new Map() })
      target = node.variants.get(val)
      target.objects++
    }
    for (const k in v) {
      let p = target.props.get(k)
      if (!p) target.props.set(k, (p = newNode()))
      add(p, v[k], splits, path ? `${path}.${k}` : k)
    }
  }
  return node
}

function addString(node, s, n = 1) {
  node.strings += n
  bumpValue(node, s, n)
  const f = detectFormat(s)
  if (f) node.formats[f] = (node.formats[f] ?? 0) + n
  const runs = maskRuns(s)
  if (!runs) return
  bumpMask(node.masks, runs, n)
  bumpMask(node.coarse, coarsen(runs), n)
}

function bumpValue(node, s, n) {
  if (node.values.has(s) || node.values.size < MAX_VALUES) node.values.set(s, (node.values.get(s) ?? 0) + n)
  else node.overflow = true
}

// Mask: each char becomes a class (A upper, a lower, 9 digit, anything else itself), runs collapsed.
function maskRuns(s) {
  if (s.length > 64) return null // long strings are free text
  const runs = []
  for (const c of s) {
    const cls = c >= '0' && c <= '9' ? '9' : c.toLowerCase() !== c ? 'A' : c.toUpperCase() !== c ? 'a' : c
    const last = runs.at(-1)
    if (last?.[0] === cls) last[1]++
    else runs.push([cls, 1])
  }
  return runs
}

// Second chance for ids/tokens like "a3F9c2": letters and digits merge into one class "w".
function coarsen(runs) {
  const out = []
  for (const [cls, len] of runs) {
    const c = 'Aa9'.includes(cls) ? 'w' : cls
    const last = out.at(-1)
    if (last?.[0] === c) last[1] += len
    else out.push([c, len])
  }
  return out
}

function bumpMask(masks, runs, n = 1, max = runs) {
  const key = runs.map((r) => r[0]).join('')
  let m = masks.get(key)
  if (!m) {
    if (masks.size >= MAX_MASKS) return
    masks.set(key, (m = { n: 0, min: runs.map((r) => r[1]), max: max.map((r) => r[1]) }))
  }
  m.n += n
  runs.forEach((r, i) => (m.min[i] = Math.min(m.min[i], r[1])))
  max.forEach((r, i) => (m.max[i] = Math.max(m.max[i], r[1])))
}

const ATOMS = { A: '\\p{Lu}', a: '\\p{Ll}', 9: '\\d', w: '[\\p{L}\\d]' }

function maskRegex(key, m) {
  return [...key]
    .map((c, i) => {
      const atom = ATOMS[c] ?? c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
      const [lo, hi] = [m.min[i], m.max[i]]
      return atom + (lo !== hi ? `{${lo},${hi}}` : lo > 1 ? `{${lo}}` : '')
    })
    .join('')
}

/** Best regex built from the top one or two masks; `n` is how many strings it covers. */
export function inferPattern(node) {
  let best = null
  for (const masks of [node.masks, node.coarse]) {
    const top = [...masks].sort((a, b) => b[1].n - a[1].n).slice(0, 2)
    if (!top.length) continue
    const use = top[0][1].n >= PATTERN_COVERAGE * node.strings ? top.slice(0, 1) : top
    const body = use.map(([k, m]) => maskRegex(k, m))
    const cand = { regex: `^${body.length > 1 ? `(?:${body.join('|')})` : body[0]}$`, n: use.reduce((s, [, m]) => s + m.n, 0) }
    if (cand.n >= PATTERN_COVERAGE * node.strings) return cand
    best ??= cand
  }
  return best
}

const DATE_TOKENS = { YYYY: '\\d{4}', YY: '\\d{2}', MM: '\\d{2}', DD: '\\d{2}', HH: '\\d{2}', mm: '\\d{2}', ss: '\\d{2}', SSS: '\\d{3}', M: '\\d{1,2}', D: '\\d{1,2}', H: '\\d{1,2}' }
// tried in this order, so day-first wins when a file cannot tell DD-MM from MM-DD
const DATE_FORMATS = ['DD-MM-YYYY', 'MM-DD-YYYY', 'DD.MM.YYYY', 'D.M.YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'M/D/YYYY', 'YYYY/MM/DD', 'YYYY-MM-DD', 'YYYYMMDD']
  .flatMap((d) => ['', ' HH:mm', ' HH:mm:ss', ' H:mm', ' H:mm:ss', 'THH:mm', 'THH:mm:ss', 'THH:mm:ss.SSS'].map((t) => d + t))
  .filter((f) => f !== 'YYYY-MM-DD') // that one is the standard "date" format

const dateFormats = new Map()
/** "DD-MM-YYYY HH:mm" -> { pattern, parse(string) -> ms since epoch (UTC) or NaN }. No built-in API parses by format. */
export function dateFormat(fmt) {
  if (dateFormats.has(fmt)) return dateFormats.get(fmt)
  const fieldsOf = []
  const pattern = '^' + fmt.replace(/YYYY|YY|MM|DD|HH|mm|ss|SSS|M|D|H|[^]/g, (t) => {
    if (!DATE_TOKENS[t]) return t.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
    fieldsOf.push(t[0])
    return `(${DATE_TOKENS[t]})`
  }) + '$'
  const re = new RegExp(pattern)
  const parse = (v) => {
    const m = fieldsOf.length && re.exec(v)
    if (!m) return NaN
    const f = { Y: 1970, M: 1, D: 1, H: 0, m: 0, s: 0, S: 0 }
    fieldsOf.forEach((c, i) => (f[c] = +m[i + 1] + (c === 'Y' && m[i + 1].length === 2 ? 2000 : 0)))
    const ms = Date.UTC(f.Y, f.M - 1, f.D, f.H, f.m, f.s, f.S)
    const d = new Date(ms)
    // Date.UTC rolls 31-02 over into March; reject that and out-of-range times
    return d.getUTCMonth() === f.M - 1 && d.getUTCDate() === f.D && f.H < 24 && f.m < 60 && f.s < 60 ? ms : NaN
  }
  dateFormats.set(fmt, { pattern, parse })
  return dateFormats.get(fmt)
}

/** How many strings of the field are valid dates in `fmt`, and their range. Sampled when values overflowed. */
export function dateScan(node, fmt) {
  node.scans ??= new Map()
  if (node.scans.has(fmt)) return node.scans.get(fmt)
  const { parse } = dateFormat(fmt)
  let hit = 0, seen = 0, min = Infinity, max = -Infinity
  for (const [v, n] of node.values) {
    seen += n
    const ms = parse(v)
    if (ms === ms) { hit += n; min = Math.min(min, ms); max = Math.max(max, ms) }
  }
  const scan = { fmt, n: seen ? Math.round((hit / seen) * node.strings) : 0, min, max }
  node.scans.set(fmt, scan)
  return scan
}

/** Known date formats that fit the field, best first. */
function dateFits(node) {
  // shortcut: candidates come from the first 5 values, so a column starting with sentinels is missed; pick a format by hand then
  const probe = [...node.values.keys()].slice(0, 5).filter((v) => v.length <= 30)
  return (node.dateFits ??= DATE_FORMATS.filter((fmt) => probe.some((v) => !isNaN(dateFormat(fmt).parse(v))))
    .map((fmt) => dateScan(node, fmt)).sort((a, b) => b.n - a.n)
    // "H:mm" reads zero-padded hours the same as "HH:mm": keep the first of formats that read every value alike
    .filter((f, i, all) => all.findIndex((g) => g.n === f.n && g.min === f.min && g.max === f.max) === i))
}

/** What a string field becomes. `ov` is the user's override: { kind, regex }. */
export function decide(node, ov = {}) {
  const pat = inferPattern(node)
  const [topFormat, topN = 0] = Object.entries(node.formats).sort((a, b) => b[1] - a[1])[0] ?? []
  const full = topN === node.strings && topFormat
  const mostly = topN >= node.strings / 2 // a mostly-matching format says more than an overfit mask
  const fits = full ? [] : dateFits(node)
  const auto = full
    ? 'f:' + full
    : fits[0]?.n === node.strings
      ? 'date'
    : !node.overflow && node.values.size <= ENUM_MAX && node.strings >= 2 * node.values.size
      ? 'enum'
      : pat && !mostly && node.strings >= MIN_PATTERN_SAMPLES && pat.n >= PATTERN_COVERAGE * node.strings
        ? 'pattern'
        : 'string'
  // mostly one format: describe the leftovers (sentinels like "n/a") on their own
  let rest
  if (auto === 'string' && mostly) {
    const left = newNode()
    for (const [v, n] of node.values) if (!FORMATS[topFormat].test(v)) addString(left, v, n)
    left.overflow = node.overflow
    rest = { format: topFormat, node: left, decision: decide(left) }
  }
  const isAuto = !ov.kind || ov.kind === 'auto'
  let kind = isAuto ? auto : ov.kind
  if ((kind === 'enum' && node.overflow) || (kind === 'pattern' && !pat)) kind = 'string'
  const autoLabel = auto === 'date' ? `date ${fits[0].fmt}` : auto === 'pattern' ? `pattern /${pat.regex}/` : rest ? `${topFormat} | ${rest.decision.autoLabel}` : auto.replace(/^f:/, '')
  const d = { kind, auto, autoLabel, pat, fits, match: node.strings }
  if (kind === 'date') {
    d.date = dateScan(node, (isAuto ? undefined : ov.fmt) ?? fits[0]?.fmt ?? 'DD-MM-YYYY')
    d.match = d.date.n
  }
  if (kind.startsWith('f:')) d.match = node.formats[kind.slice(2)] ?? 0
  else if (kind === 'pattern') d.match = pat.n
  else if (kind === 'custom') {
    try {
      const re = new RegExp(ov.regex ?? '', 'u')
      let hit = 0, seen = 0
      for (const [v, n] of node.values) { seen += n; if (re.test(v)) hit += n }
      d.match = seen ? Math.round((hit / seen) * node.strings) : 0 // scaled when values overflowed
      d.regex = ov.regex ?? ''
    } catch (e) {
      d.error = e.message
      d.kind = 'string'
    }
  } else if (kind === 'string' && isAuto) d.rest = rest
  // data values that reach the output, for the UI to highlight
  d.leaks = d.kind === 'enum' ? [...node.values.keys()] : (d.rest?.decision.leaks ?? [])
  return d
}

function stringAlts(node, d) {
  if (d.rest) return [{ type: 'string', format: d.rest.format }, ...stringAlts(d.rest.node, d.rest.decision)]
  const s = { type: 'string' }
  if (d.kind.startsWith('f:')) s.format = d.kind.slice(2)
  else if (d.kind === 'enum') s.enum = [...node.values.keys()].sort()
  else if (d.kind === 'pattern') s.pattern = d.pat.regex
  else if (d.kind === 'custom') s.pattern = d.regex
  else if (d.kind === 'date') Object.assign(s, { pattern: dateFormat(d.date.fmt).pattern, description: `date as ${d.date.fmt}` })
  return [s]
}

function merge(into, from) {
  for (const k of ['count', 'nulls', 'strings', 'ints', 'floats', 'bools', 'objects', 'arrays']) into[k] += from[k]
  into.overflow ||= from.overflow
  for (const x of from.nums) into.nums.push(x)
  for (const [v, n] of from.values) bumpValue(into, v, n)
  for (const f in from.formats) into.formats[f] = (into.formats[f] ?? 0) + from.formats[f]
  for (const which of ['masks', 'coarse'])
    for (const [key, m] of from[which]) {
      const runs = (lens) => [...key].map((c, i) => [c, lens[i]])
      bumpMask(into[which], runs(m.min), m.n, runs(m.max))
    }
  for (const [k, p] of from.props) {
    if (!into.props.has(k)) into.props.set(k, newNode())
    merge(into.props.get(k), p)
  }
  if (from.items) merge((into.items ??= newNode()), from.items)
  return into
}

const keyKind = (k) => (/^\d+$/.test(k) ? 'integer' : detectFormat(k))
const signature = (n) => (n.objects && !n.strings && !n.arrays ? [...n.props.keys()].sort().join('\0') : null)

/** Object whose keys are data (ids, emails...) rather than field names. Returns { format } or undefined. */
function mapKeys(node) {
  const keys = [...node.props.keys()]
  const kind = keys.length >= 3 && keyKind(keys[0])
  if (kind && keys.every((k) => keyKind(k) === kind)) return { format: kind }
  if (keys.length > 20) {
    const sig = signature(node.props.get(keys[0]))
    if (sig !== null && keys.every((k) => signature(node.props.get(k)) === sig)) return {}
  }
}

/** -> { schema, fields }: JSON Schema plus one entry per scalar field for the UI. */
export function build(root, overrides = {}) {
  const fields = []
  const empty = [] // always-null fields: kept in the schema, hidden from the field list
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', ...walk(root, '', { count: root.count, raw: '' }) }
  return { schema, fields, empty }

  // `path` is unique and keys the overrides; `label` is what the UI shows (no variant tag, that goes in `badge`);
  // `raw` is the path `add` saw, which splits are keyed by
  function walk(node, path, { count, raw, parent, key, label = path, badge } = {}) {
    const alts = []
    const field = { path, label, badge, node, parent, key, present: count ? node.count / count : 1 }
    const sub = (suffix) => ({ raw: raw === undefined ? undefined : raw + suffix, label: label + suffix, badge })
    if (node.strings) {
      field.decision = decide(node, overrides[path])
      alts.push(...stringAlts(node, field.decision))
    }
    if (node.nums.length) {
      const t = { type: node.floats ? 'number' : 'integer' }
      const st = numStats(node), ov = overrides[path] ?? {}
      // a number that never changes is a constant
      const auto = st.distinct === 1 && node.nums.length > 1 ? 'enum' : 'plain'
      const kind = ov.num ?? auto
      field.num = { kind, auto }
      if (kind === 'enum' && st.values) {
        t.enum = [...st.values]
        field.numEnum = true
      } else if (kind === 'unix-s' || kind === 'unix-ms') {
        t.description = `unix time in ${kind === 'unix-s' ? 'seconds' : 'milliseconds'}`
        const k = kind === 'unix-s' ? 1000 : 1
        field.num.range = [st.min * k, st.max * k]
      } else if (kind === 'date') {
        const fmt = ov.numFmt || 'YYYYMMDD'
        t.description = `date as ${fmt}`
        // shortcut: range from the smallest and largest number, right for year-first formats only
        field.num.range = [st.min, st.max].map((n) => dateFormat(fmt).parse(String(n)))
      }
      alts.push(t)
    }
    if (node.bools) alts.push({ type: 'boolean' })
    if (alts.length) fields.push(field)
    else if (node.nulls && !node.objects && !node.arrays) empty.push(label)
    // schema of an object with `props`; children get paths under `base`
    const object = (props, objects, base, { tag, strict = true } = {}) => {
      const properties = {}, required = []
      for (const [k, p] of props) {
        const dot = (x) => (x ? `${x}.${k}` : k)
        properties[k] = tag && k === node.splitKey
          ? { const: tag.value }
          : walk(p, dot(base), { count: objects, raw: raw === undefined ? undefined : dot(raw), parent: raw, key: k, label: dot(label), badge: tag?.badge ?? badge })
        if (p.count === objects) required.push(k)
      }
      return { type: 'object', properties, required, ...(strict && { additionalProperties: false }) }
    }
    if (node.variants) {
      // shortcut: a split object is never map-collapsed or merged; its path cannot sit inside a collapsed map
      const variants = [...node.variants].sort(([a], [b]) => (a === null) - (b === null) || (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true })))
      const live = (p) => p && p.nulls < p.count
      const kind = (p) => [p.strings && decide(p).kind.replace(/^(?!f:).*/, 'string'), p.nums.length && 'number', p.bools && 'boolean', p.objects && 'object', p.arrays && 'array'].filter(Boolean).join()
      const keys = [...new Set(variants.flatMap(([, o]) => [...o.props.keys()]))].filter((k) => k !== node.splitKey)
      // a field with values of the same kind in every variant is described once, for all of them
      // ...and so is a field that is empty in all of them
      const shared = keys.filter((k) => {
        const ps = variants.map(([, o]) => o.props.get(k))
        return !ps.some(live) || (ps.every(live) && new Set(ps.map(kind)).size === 1)
      })
      const common = new Map(shared.map((k) => [k, variants.reduce((m, [, o]) => (o.props.has(k) ? merge(m, o.props.get(k)) : m), newNode())]))
      const union = shared.length ? object(common, node.objects, path, { strict: false }) : { type: 'object' }
      union.anyOf = variants.map(([value, o]) => {
        const tag = { variant: true, path: `${path}<${node.splitKey}=${JSON.stringify(value)}>`, parent: raw, key: node.splitKey, value, count: o.objects, total: node.objects }
        tag.badge = `${node.splitKey} = ${JSON.stringify(value)}`
        fields.push(tag)
        // fields that are always empty in this variant are left out of it
        const own = [...o.props].filter(([k, p]) => k === node.splitKey || (live(p) && !shared.includes(k)))
        return object(own, o.objects, tag.path, { tag, strict: false })
      })
      alts.push(union)
    } else if (node.objects) {
      const map = mapKeys(node)
      if (map) {
        const value = [...node.props.values()].reduce(merge, newNode())
        const names = map.format === 'integer' ? { pattern: '^\\d+$' } : map.format && { format: map.format }
        alts.push({ type: 'object', ...(names && { propertyNames: names }), additionalProperties: walk(value, path + '{}', { label: label + '{}', badge }) })
      } else alts.push(object(node.props, node.objects, path))
    }
    if (node.arrays) alts.push({ type: 'array', ...(node.items && { items: walk(node.items, path + '[]', sub('[]')) }) })
    if (!alts.length) return node.nulls ? { type: 'null' } : {}
    if (alts.length > 1) return { anyOf: node.nulls ? [...alts, { type: 'null' }] : alts }
    const s = alts[0]
    if (node.nulls) {
      s.type = [s.type, 'null']
      s.enum?.push(null)
    }
    return s
  }
}

/** JSON Schema (the subset `build` emits) -> TypeScript type expression. */
export function toTS(s, ind = '') {
  if (s.anyOf) {
    const union = s.anyOf.map((x) => toTS(x, ind)).join(' | ')
    if (!s.properties) return union
    // split object: shared fields & (variant | variant)
    const base = `${toTS({ ...s, anyOf: undefined, type: 'object' }, ind)} & (${union})`
    return [].concat(s.type).includes('null') ? `(${base}) | null` : base
  }
  if ('const' in s) return JSON.stringify(s.const)
  const types = [].concat(s.type ?? [])
  const t = types.find((x) => x !== 'null')
  const note = (x) => (x ? ` /* ${x.replaceAll('*/', '*\\/')} */` : '')
  let out
  if (t === 'string')
    out = s.enum
      ? s.enum.filter((v) => v !== null).map((v) => JSON.stringify(v)).join(' | ')
      : 'string' + note(s.format ?? s.description ?? (s.pattern && `/${s.pattern}/`))
  else if (s.enum) out = s.enum.filter((v) => v !== null).join(' | ') // numeric enum
  else if (t === 'integer' || (t === 'number' && s.description)) out = 'number' + note(s.description ?? 'integer')
  else if (t === 'number' || t === 'boolean') out = t
  else if (t === 'array') {
    const item = s.items ? toTS(s.items, ind) : 'unknown'
    out = /^\w+$/.test(item) ? item + '[]' : `Array<${item}>`
  } else if (t === 'object' && s.properties) {
    const inner = ind + '  '
    const lines = Object.entries(s.properties).map(([k, v]) => {
      const key = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)
      return `${inner}${key}${s.required.includes(k) ? '' : '?'}: ${toTS(v, inner)}`
    })
    out = lines.length ? `{\n${lines.join('\n')}\n${ind}}` : '{}'
  } else if (t === 'object') {
    const names = s.propertyNames
    out = `Record<string${note(names?.format ?? names?.pattern)}, ${toTS(s.additionalProperties, ind)}>`
  } else return types.length ? 'null' : 'unknown'
  return types.includes('null') ? out + ' | null' : out
}

/** Summary of a numeric field for the UI (never part of the schema). Outliers use Tukey's 1.5 x IQR fences. */
export function numStats(node) {
  if (node.stats || !node.nums.length) return node.stats
  const a = Float64Array.from(node.nums).sort()
  const last = a.length - 1
  const q = (p) => {
    const i = last * p, lo = Math.floor(i)
    return a[lo] + (a[Math.min(lo + 1, last)] - a[lo]) * (i - lo)
  }
  const [q1, median, q3] = [q(0.25), q(0.5), q(0.75)]
  const [loFence, hiFence] = [q1 - 1.5 * (q3 - q1), q3 + 1.5 * (q3 - q1)]
  let sum = 0, lo = 0, hi = last
  for (const x of a) sum += x
  const mean = sum / a.length
  let sq = 0
  for (const x of a) sq += (x - mean) ** 2
  while (a[lo] < loFence) lo++
  while (a[hi] > hiFence) hi--
  const distinct = new Set(a)
  const part = (b) => b.length && { n: b.length, min: b[0], median: b[(b.length - 1) >> 1], max: b.at(-1), mean: b.reduce((x, y) => x + y, 0) / b.length }
  return (node.stats = {
    min: a[0], q1, median, q3, max: a[last], mean, sd: Math.sqrt(sq / a.length),
    whiskerLo: a[lo], whiskerHi: a[hi], low: part(a.subarray(0, lo)), high: part(a.subarray(hi + 1)), // outliers below / above the fences, 0 when none
    distinct: distinct.size, zeros: a.filter((x) => x === 0).length,
    values: distinct.size <= 100 ? [...distinct] : null, // sorted; offered as an enum
  })
}

/** Length range, date range and dirty values of a string field, from the tracked values. For the UI only. */
export function strStats(node) {
  if (node.sstats || !node.values.size) return node.sstats
  let minLen = Infinity, maxLen = 0, padded = 0, dateMin, dateMax
  const folded = new Map() // trimmed lowercase -> the distinct spellings seen
  for (const [v, n] of node.values) {
    minLen = Math.min(minLen, v.length)
    maxLen = Math.max(maxLen, v.length)
    const t = v.trim()
    if (t !== v) padded += n
    const k = t.toLowerCase()
    folded.has(k) ? folded.get(k).push(v) : folded.set(k, [v])
    if (FORMATS.date.test(v) || FORMATS['date-time'].test(v)) {
      const ms = Date.parse(v)
      if (!(ms >= dateMin?.[0])) dateMin = [ms, v]
      if (!(ms <= dateMax?.[0])) dateMax = [ms, v]
    }
  }
  const variants = [...folded.values()].filter((g) => g.length > 1)
  return (node.sstats = {
    minLen, maxLen, padded, variants: variants.length, example: variants[0],
    dateMin: dateMin?.[1], dateMax: dateMax?.[1],
  })
}
