// Run: node glucose/glucose.test.mjs
import assert from 'node:assert/strict'
import { agp, carbRatios, cyclePhase, detectCycles, dayFromIso, grid, groupPoints, matcher, merge, parseRows, parseTime, patterns, stats, windows } from './glucose.js'

const HEAD = ['Device', 'Serial Number', 'Device Timestamp', 'Record Type', 'Historic Glucose mg/dL', 'Scan Glucose mg/dL',
  'Non-numeric Rapid-Acting Insulin', 'Rapid-Acting Insulin (units)', 'Non-numeric Food', 'Carbohydrates (grams)',
  'Carbohydrates (servings)', 'Non-numeric Long-Acting Insulin', 'Long-Acting Insulin Value (units)', 'Notes']
const row = (time, type, cells = {}) => HEAD.map((h) => (h === 'Device Timestamp' ? time : h === 'Record Type' ? String(type) : h === 'Device' ? 'FreeStyle Libre 3' : cells[h] ?? ''))
const rows = [
  ['Glucose Data', 'Generated on', '01-01-2025 00:00'], // metadata line above the header
  HEAD,
  row('01-06-2025 08:00', 0, { 'Historic Glucose mg/dL': '100' }),
  row('01-06-2025 08:15', 0, { 'Historic Glucose mg/dL': '130' }),
  row('01-06-2025 08:07', 1, { 'Scan Glucose mg/dL': '110' }),
  row('01-06-2025 12:00', 0, { 'Historic Glucose mg/dL': '200' }), // isolated: gap > 30 min on both sides
  row('01-06-2025 08:00', 4, { 'Rapid-Acting Insulin (units)': '4,5' }),
  row('01-06-2025 22:00', 4, { 'Long-Acting Insulin Value (units)': '12' }),
  row('01-06-2025 08:05', 5, { 'Carbohydrates (grams)': '45' }),
  row('01-06-2025 09:00', 6, { Notes: 'Running in the park' }),
  row('01-06-2025 09:30', 6, { Notes: '' }), // empty note ignored
  ['garbage'],
]

assert.equal(parseTime('01-06-2025 08:15'), Date.UTC(2025, 5, 1, 8, 15) / 60000)
const { records } = parseRows(rows)
const kinds = records.map((r) => r.k).sort().join('')
assert.equal(kinds, 'fhhhlnrs')
assert.equal(records.find((r) => r.k === 'r').v, 4.5)
assert.equal(records.find((r) => r.k === 'l').v, 12)
assert.equal(records.find((r) => r.k === 'n').s, 'Running in the park')
assert.throws(() => parseRows([['a', 'b'], ['c', 'd']]), /Not a FreeStyle Libre export/)

// Slovak headers work too.
const sk = parseRows([['Pomôcka', 'Časová pečiatka pomôcky', 'Typ záznamu', 'Historická glukóza mg/dl'], ['x', '02-06-2025 10:00', '0', '95']])
assert.deepEqual(sk.records, [{ t: Date.UTC(2025, 5, 2, 10) / 60000, k: 'h', v: 95 }])

// Merging the same export twice changes nothing.
const all = merge(records, records)
assert.equal(all.length, records.length)

// Grid: scan at 08:07 joins the curve, interpolation between, isolated 12:00 kept, nothing across the gap.
const g = grid(all)
const at = (hh, mm) => g.v[g.t.indexOf(Date.UTC(2025, 5, 1, hh, mm) / 60000)]
assert.equal(at(8, 0), 100)
assert.equal(at(8, 5), 100 + (10 * 5) / 7)
assert.equal(at(8, 10), 110 + (20 * 3) / 8)
assert.equal(at(8, 15), 130)
assert.equal(at(12, 0), 200)
assert.equal(at(9, 0), undefined)

const s = stats([50, 60, 100, 200, 300])
assert.deepEqual(s.tir, [0.2, 0.2, 0.2, 0.2, 0.2])
assert.equal(Math.round(s.mean), 142)

// AGP: constant 100 everywhere gives 100 in every band.
const flat = Array.from({ length: 288 * 3 }, (_, i) => [i * 5, 100])
assert.ok(agp(flat).every((b) => b.every((v) => v === 100)))

const m = matcher('cvicenie, PIZZA')
assert.ok(m('Cvičenie ráno') && m('pizza margherita') && !m('kaša'))
assert.equal(matcher(' , '), null)

// Cycles: matches within 10 days collapse into one start.
const d0 = dayFromIso('2025-01-01')
const notes = [0, 2, 28, 57].map((d) => ({ t: (d0 + d) * 1440 + 600, k: 'n', s: 'Period started' }))
const starts = detectCycles(notes, 'period')
assert.deepEqual(starts, [d0, d0 + 28, d0 + 57])
assert.equal(cyclePhase(d0 + 2, starts), 0) // day 3: menstrual
assert.equal(cyclePhase(d0 + 8, starts), 1) // day 9: follicular
assert.equal(cyclePhase(d0 + 13, starts), 2) // day 14 of a 28-day cycle: ovulation
assert.equal(cyclePhase(d0 + 20, starts), 3) // luteal
assert.equal(cyclePhase(d0 - 1, starts), null)
assert.equal(cyclePhase(d0 + 57 + 50, starts), null) // too long after the last start

// Groups by weekday / weekend.
const week = Array.from({ length: 7 * 288 }, (_, i) => [d0 * 1440 + i * 5, 100])
const wg = groupPoints({ t: week.map((p) => p[0]), v: week.map((p) => p[1]) }, Array.from({ length: 7 }, (_, i) => d0 + i), 'weekend')
assert.deepEqual(wg.map((x) => [x.label, x.days.size]), [['Weekday', 5], ['Weekend', 2]])

// Event windows: rise from baseline.
const ramp = { t: Array.from({ length: 100 }, (_, i) => i * 5), v: Array.from({ length: 100 }, (_, i) => 100 + i) }
const [w] = windows(ramp, [{ t: 100 }], 60, 60)
assert.equal(w.base, 120)
assert.equal(w.peak, 132)
assert.equal(w.rise, 12)
assert.equal(w.peakAt, 60)

// Pattern flags: lows every night.
const nights = []
for (let d = 0; d < 7; d++) for (let x = 0; x < 1440; x += 5) nights.push([(d0 + d) * 1440 + x, x >= 120 && x < 180 ? 60 : 120])
assert.ok(patterns(nights).some((f) => f.text.startsWith('Overnight lows') && f.text.includes('7 of 7')))

// Carb ratio: 45 g with 4.5 u, in range 3 h later.
const meal = [{ t: 0, k: 'f', v: 45 }, { t: 5, k: 'r', v: 4.5 }]
const [cr] = carbRatios(meal, { t: [180], v: [140] })
assert.equal(cr.ratio, 10)
assert.equal(cr.inRange, true)

console.log('glucose: all tests passed')
