import { expect, it } from 'vitest'
import { IR, getLoadSubsetPredicateBranches } from '@tanstack/db'
import { receiptCovers, type Receipt } from '../src/receipt-coverage.js'
const eq = (column: string, value: number) => new IR.Func('eq', [new IR.PropRef([column]), new IR.Value(value)]) as IR.BasicExpression<boolean>
const and = (...args: IR.BasicExpression<boolean>[]) => new IR.Func('and', args) as IR.BasicExpression<boolean>
const or = (...args: IR.BasicExpression<boolean>[]) => new IR.Func('or', args) as IR.BasicExpression<boolean>
const proof = (where: IR.BasicExpression<boolean>, overrides: Partial<Receipt> = {}): Receipt => ({ part: 'single', generation: 0, rowCount: 2, branches: getLoadSubsetPredicateBranches(where), query: { where, limit: 41 }, ...overrides })
it('exhausted union branches cover refinements without combining incomplete receipts', () => {
  expect(receiptCovers({ where: and(eq('x', 1), eq('y', 1)) }, [proof(or(eq('x', 1), eq('x', 2)))], 0)).toBe(true)
  expect(receiptCovers({ where: eq('x', 1) }, [proof(and(eq('x', 1), eq('y', 1))), proof(and(eq('x', 1), eq('y', 2)))], 0)).toBe(false)
})
it('saturation, offsets, cursor parts, stale generations and malformed counts cannot certify exhaustion', () => {
  const where = eq('x', 1), request = { where }
  for (const receipt of [proof(where, { rowCount: 41 }), proof(where, { rowCount: -1 }), proof(where, { rowCount: NaN }),
    proof(where, { generation: 1 }), proof(where, { part: 'current' }), proof(where, { part: 'from' }),
    proof(where, { query: { where, offset: 1 } }), proof(where, { query: { where, limit: 0 } })]) {
    expect(receiptCovers(request, [receipt], 0)).toBe(false)
  }
  for (const request of [{ where, refetch: true }, { where, signal: AbortSignal.abort() }, {}]) expect(receiptCovers(request, [proof(where)], 0)).toBe(false)
})
it('generated positive claims are sound against an independent finite equality model', () => {
  type P = { ir: IR.BasicExpression<boolean>; accepts: (row: { x: number; y: number }) => boolean }
  const atoms: P[] = [0, 1, 2].flatMap(value => ['x', 'y'].map(column => ({ ir: eq(column, value), accepts: (row: any) => row[column] === value })))
  const predicates = [...atoms]
  for (const a of atoms) for (const b of atoms) {
    predicates.push({ ir: and(a.ir, b.ir), accepts: row => a.accepts(row) && b.accepts(row) })
    predicates.push({ ir: or(a.ir, b.ir), accepts: row => a.accepts(row) || b.accepts(row) })
  }
  const rows = [-1, 0, 1, 2].flatMap(x => [-1, 0, 1, 2].map(y => ({ x, y })))
  let claims = 0
  for (const acquired of predicates) for (const requested of predicates) if (receiptCovers({ where: requested.ir }, [proof(acquired.ir)], 0)) {
    claims++; expect(rows.every(row => !requested.accepts(row) || acquired.accepts(row))).toBe(true)
  }
  expect(predicates.length).toBe(78); expect(claims).toBeGreaterThan(100)
})
