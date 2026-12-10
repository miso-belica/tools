// Run: node data-sniffer/infer.test.mjs
import assert from 'node:assert/strict'
import { add, build, coerce, newNode, numStats, strStats, toTS } from './infer.js'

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

console.log('ok')
