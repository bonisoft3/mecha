import { describe, expect, it } from 'vitest'
import { fakeElectric, type FakeRow } from './fake-electric.js'

function fixture(type: string, values: string[]) {
  const electric = fakeElectric({
    schema: { item: { id: { type: 'text' }, value: { type } } },
    rows: { item: values.map((value, i) => ({ id: String(i), value })) },
  })
  return async (where: string, value: string, order?: string, limit?: number) => {
    const url = new URL('http://fake/v1/shape')
    url.searchParams.set('table', 'item')
    url.searchParams.set('subset__where', where)
    url.searchParams.set('subset__params', JSON.stringify({ 1: value }))
    if (order !== undefined) url.searchParams.set('subset__order_by', order)
    if (limit !== undefined) url.searchParams.set('subset__limit', String(limit))
    const body = await (await electric.fetcher(url)).json()
    return body.data.map((message: { value: FakeRow }) => message.value.value)
  }
}

describe('fake Electric bounded numeric subsets', () => {
  it.each(['limit', 'offset'])('requires ordering when a subset supplies %s', async (parameter) => {
    const electric = fakeElectric({ schema: { item: { id: { type: 'text' } } } })
    const url = new URL('http://fake/v1/shape')
    url.searchParams.set('table', 'item')
    url.searchParams.set('subset__where', '"id" = $1')
    url.searchParams.set('subset__params', JSON.stringify({ 1: 'one' }))
    url.searchParams.set(`subset__${parameter}`, '1')
    const response = await electric.fetcher(url)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      message: 'Invalid request',
      errors: { subset: { order_by: ['order_by is required when limit or offset is present'] } },
    })
    url.searchParams.set('subset__order_by', '"id" ASC')
    expect((await electric.fetcher(url)).status).toBe(200)
  })

  it('distinguishes adjacent int8 values beyond JavaScript integer precision', async () => {
    const smaller = '9007199254740992', larger = '9007199254740993'
    const read = fixture('int8', [larger, smaller])
    expect(await read('"value" = $1', smaller)).toEqual([smaller])
    expect(await read('"value" > $1', smaller)).toEqual([larger])
    expect(await read('"value" >= $1', smaller, '"value" ASC', 1)).toEqual([smaller])
    expect(await read('"value" >= $1', smaller, '"value" DESC', 1)).toEqual([larger])
  })

  it('compares exact decimals across scales and signs before limiting', async () => {
    const read = fixture('numeric', ['1.00000000000000000002', '1.00000000000000000001', '-0.01', '-0.1', '1.0'])
    expect(await read('"value" = $1', '1.000')).toEqual(['1.0'])
    expect(await read('"value" > $1', '1', '"value" ASC', 1)).toEqual(['1.00000000000000000001'])
    expect(await read('"value" < $1', '0', '"value" ASC', 1)).toEqual(['-0.1'])
  })

  it('rejects unsupported numeric spellings instead of approximating them', async () => {
    const read = fixture('numeric', ['1'])
    await expect(read('"value" = $1', 'NaN')).rejects.toThrow('unsupported fake numeric')
    await expect(read('"value" = $1', '1e100')).rejects.toThrow('unsupported fake numeric')
  })

  it('keeps ANY comparisons exact and refuses unsupported operators', async () => {
    const read = fixture('int8', ['9007199254740992', '9007199254740993'])
    expect(await read('"value" = ANY($1)', '{9007199254740993}')).toEqual(['9007199254740993'])
    await expect(read('"value" > ANY($1)', '{9007199254740993}')).rejects.toThrow('unsupported fake ANY comparison')
  })
})
