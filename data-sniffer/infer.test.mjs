// Run: node data-sniffer/infer.test.mjs
import assert from 'node:assert/strict'
import { dateFormat, add, build, coerce, newNode, numStats, strStats, toTS } from './infer.js'

const users = Array.from({ length: 60 }, (_, i) => ({
  id: `${String(i).padStart(8, '0')}-1111-4222-8333-444455556666`,
  email: `user${i}@example.com`,
  phone: i % 7 ? `+421 9${String(i).padStart(2, '0')} 123 456` : null,
  status: ['active', 'banned', 'pending'][i % 3],
  created: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
  order: `AB-${1000 + i}`,
  token: (i * 7919 + 12345).toString(36) + 'Zx9',
  mostlyEmail: i % 10 ? `u${i}@example.com` : 'n/a',
  emailOrJunk: i ? `u${i}@example.com` : 'call me',
  bio: 'word '.repeat(i % 9) + i,
  age: 20 + i,
  ...(i % 5 ? {} : { note: `free text number ${i} here` }),
}))
const data = { users, byEmail: Object.fromEntries(users.map((u) => [u.email, { score: 1.5 }])) }

const root = add(newNode(), data)
const { schema, fields } = build(root)
const u = schema.properties.users.items.properties

assert.equal(u.id.format, 'uuid')
assert.equal(u.email.format, 'email')
assert.deepEqual(u.phone, { type: ['string', 'null'], format: 'phone' })
assert.deepEqual(u.status.enum, ['active', 'banned', 'pending'])
assert.equal(u.created.format, 'date-time')
assert.equal(u.order.pattern, '^\\p{Lu}{2}\\-\\d{4}$')
assert.match(u.token.pattern, /^\^\[\\p\{L\}\\d\]\{\d+,\d+\}\$$/) // mixed letters/digits fall back to the coarse mask
// a mostly-matching format keeps the format and describes the leftovers separately
assert.deepEqual(u.mostlyEmail, { anyOf: [{ type: 'string', format: 'email' }, { type: 'string', enum: ['n/a'] }] })
assert.deepEqual(u.emailOrJunk, { anyOf: [{ type: 'string', format: 'email' }, { type: 'string' }] })
assert.deepEqual(fields.find((f) => f.path === 'users[].mostlyEmail').decision.leaks, ['n/a'])
assert.match(toTS(schema), /mostlyEmail: string \/\* email \*\/ \| "n\/a"/)
assert.deepEqual(u.bio, { type: 'string' })
assert.equal(u.age.type, 'integer')
assert.ok(!schema.properties.users.items.required.includes('note'))

// keys that are data collapse to a map; no email may appear anywhere in the output
assert.deepEqual(schema.properties.byEmail.propertyNames, { format: 'email' })
assert.equal(schema.properties.byEmail.additionalProperties.properties.score.type, 'number')
assert.ok(!JSON.stringify(schema).includes('@example.com'))
assert.ok(fields.some((f) => f.path === 'users[].email') && fields.some((f) => f.path === 'byEmail{}.score'))

// overrides
const over = build(root, {
  'users[].status': { kind: 'string' },
  'users[].email': { kind: 'custom', regex: '^user\\d+@' },
  'users[].bio': { kind: 'custom', regex: '(' },
}).schema.properties.users.items.properties
assert.deepEqual(over.status, { type: 'string' })
assert.equal(over.email.pattern, '^user\\d+@')
assert.deepEqual(over.bio, { type: 'string' }) // invalid regex falls back

const ts = toTS(schema)
assert.match(ts, /email: string \/\* email \*\//)
assert.match(ts, /phone: string \/\* phone \*\/ \| null/)
assert.match(ts, /status: "active" \| "banned" \| "pending"/)
assert.match(ts, /note\?: string/)
assert.match(ts, /byEmail: Record<string \/\* email \*\/, \{/)

assert.deepEqual(['', '007', '42', '1.5', 'true', '+421900123456', '12345678901234567890'].map(coerce),
  [null, '007', 42, 1.5, true, '+421900123456', '12345678901234567890'])

const st = numStats(add(newNode(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 100]).items)
assert.deepEqual([st.min, st.q1, st.median, st.q3, st.max, st.mean], [1, 3.25, 5.5, 7.75, 100, 14.5])
assert.deepEqual([st.low, st.high, st.whiskerLo, st.whiskerHi], [0, { n: 1, min: 100, median: 100, max: 100, mean: 100 }, 1, 9])

const ss = strStats(add(newNode(), ['Active', 'active', 'active ', 'x', '2025-09-04', '2024-01-02T10:00:00Z', '2026-03-01']).items)
assert.deepEqual(ss, { minLen: 1, maxLen: 20, padded: 1, variants: 1, example: ['Active', 'active', 'active '], dateMin: '2024-01-02T10:00:00Z', dateMax: '2026-03-01' })

// discriminated union: split rows by a field; shared fields are described once, the rest per variant
const rows = Array.from({ length: 30 }, (_, i) => ({ dev: 'X' + i, type: i % 3 ? 0 : 1, glucose: i % 3 ? 5 + i : null, note: i % 3 ? null : `n${i}`, never: null }))
const split = build(add(newNode(), rows, { '[]': 'type' }))
const un = split.schema.items
assert.deepEqual([Object.keys(un.properties), un.required, un.additionalProperties], [['dev', 'never'], ['dev', 'never'], undefined])
assert.deepEqual([un.properties.never, split.empty], [{ type: 'null' }, ['[].never']])
assert.deepEqual(un.anyOf.map((v) => [v.properties.type, Object.keys(v.properties)]), [
  [{ const: 0 }, ['type', 'glucose']],
  [{ const: 1 }, ['type', 'note']],
])
assert.deepEqual(split.fields.map((f) => [f.path, f.label, f.badge]), [
  ['[].dev', '[].dev', undefined],
  ['[]<type=0>', undefined, 'type = 0'],
  ['[]<type=0>.glucose', '[].glucose', 'type = 0'],
  ['[]<type=1>', undefined, 'type = 1'],
  ['[]<type=1>.note', '[].note', 'type = 1'],
])
assert.deepEqual([split.fields[1].count, split.fields[1].total, split.fields[2].parent, split.fields[2].key, split.fields[0].node.count], [20, 30, '[]', 'glucose', 30])
assert.match(toTS(split.schema), /dev: string.*\n\s+never: null\n\} & \(\{\n\s+type: 0\n\s+glucose: number/)

// always-null fields stay in the schema but are hidden from the field list
const plain = build(add(newNode(), rows))
assert.deepEqual(plain.empty, ['[].never'])
assert.deepEqual(plain.schema.items.properties.never, { type: 'null' })
assert.ok(!plain.fields.some((f) => f.path === '[].never'))

// numeric enum override
const numEnum = build(add(newNode(), rows), { '[].type': { num: 'enum' } })
assert.deepEqual(numEnum.schema.items.properties.type, { type: 'integer', enum: [0, 1] })
assert.match(toTS(numEnum.schema), /type: 0 \| 1/)

// dates: named formats for strings, unix time and formats for numbers; constants; variants in ascending order
assert.equal(dateFormat('DD-MM-YYYY HH:mm').parse('08-12-2023 02:01'), Date.UTC(2023, 11, 8, 2, 1))
assert.deepEqual(['31-02-2023 10:00', '08-13-2023 02:01', '08-12-2023 25:01', 'x'].map(dateFormat('DD-MM-YYYY HH:mm').parse), [NaN, NaN, NaN, NaN])
const stamps = Array.from({ length: 40 }, (_, i) => ({
  at: `${String((i % 28) + 1).padStart(2, '0')}-12-2023 02:${String(i).padStart(2, '0')}`, // day goes past 12, so only day-first fits
  unix: 1700000000 + i * 86400, ymd: 20231201 + (i % 28), flag: i % 3 ? 1 : null, kind: ['b', 'a', 'c'][i % 3], n: [10, 2, 1][i % 3],
}))
const sNode = add(newNode(), stamps)
const dated = build(sNode, { '[].unix': { num: 'unix-s' }, '[].ymd': { num: 'date', numFmt: 'YYYYMMDD' } })
const dp = dated.schema.items.properties
assert.deepEqual(dp.at, { type: 'string', pattern: '^(\\d{2})\\-(\\d{2})\\-(\\d{4}) (\\d{2}):(\\d{2})$', description: 'date as DD-MM-YYYY HH:mm' })
const at = dated.fields.find((f) => f.path === '[].at').decision
assert.deepEqual([at.autoLabel, at.match, at.date.min, at.date.max, at.fits.map((f) => f.fmt)],
  ['date DD-MM-YYYY HH:mm', 40, Date.UTC(2023, 11, 1, 2, 0), Date.UTC(2023, 11, 28, 2, 27), ['DD-MM-YYYY HH:mm', 'MM-DD-YYYY HH:mm']])
assert.deepEqual(dp.unix, { type: 'integer', description: 'unix time in seconds' })
assert.deepEqual(dated.fields.find((f) => f.path === '[].unix').num.range, [1700000000000, (1700000000 + 39 * 86400) * 1000])
assert.deepEqual(dated.fields.find((f) => f.path === '[].ymd').num.range, [Date.UTC(2023, 11, 1), Date.UTC(2023, 11, 28)])
assert.deepEqual(dp.flag, { type: ['integer', 'null'], enum: [1, null] }) // one distinct number -> constant
assert.deepEqual(build(sNode, { '[].flag': { num: 'plain' } }).schema.items.properties.flag, { type: ['integer', 'null'] })
assert.match(toTS(dated.schema), /at: string \/\* date as DD-MM-YYYY HH:mm \*\/\n\s+unix: number \/\* unix time in seconds \*\/\n\s+ymd: number \/\* date as YYYYMMDD \*\/\n\s+flag: 1 \| null/)
const order = (key) => build(add(newNode(), stamps, { '[]': key })).fields.filter((f) => f.variant).map((f) => f.value)
assert.deepEqual([order('kind'), order('n'), order('flag')], [['a', 'b', 'c'], [1, 2, 10], [1, null]])

console.log('ok')
