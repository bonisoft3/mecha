interface CloseReceipt {
  key: string
  status: number
  body: string
}

interface BridgeInstance {
  fetch(request: Request): Promise<Response>
  running(): boolean
  destroy(): Promise<void>
  receipt(): Promise<CloseReceipt | undefined>
  retire(receipt: CloseReceipt): Promise<void>
}

/** A key is a single lifetime. Serialize the upgrade handshake, startup and
 * close so a pending start cannot revive the instance after retirement. */
export class BridgeLifetime {
  #gate = Promise.resolve()

  constructor(private instance: BridgeInstance) {}

  async fetch(request: Request): Promise<Response> {
    const turn = this.#gate
    const next = Promise.withResolvers<void>()
    this.#gate = next.promise
    await turn
    try {
      return await this.#serve(request)
    } finally {
      next.resolve()
    }
  }

  async #serve(request: Request): Promise<Response> {
    const key = request.headers.get('Idempotency-Key')
    const receipt = await this.instance.receipt()
    if (receipt) {
      if (this.instance.running()) await this.instance.destroy()
      return key === receipt.key ? new Response(receipt.body, { status: receipt.status, headers: { 'Content-Type': 'application/json' } }) : new Response(null, { status: 410 })
    }
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket' && !this.instance.running()) return new Response(null, { status: 410 })
    const response = await this.instance.fetch(request)
    if (response.headers.get('X-Pronto-Bridge-Retire') !== '1') return response
    if (!response.ok || !key || !response.headers.get('Content-Type')?.startsWith('application/json')) throw new Error('a retiring bridge must return a successful JSON receipt to an idempotent effect')
    if (!response.body) throw new Error('missing bridge close receipt')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let body = ''
    let size = 0
    for await (const bytes of response.body) {
      size += bytes.byteLength
      if (size > 65536) throw new Error('bridge close receipt exceeds 64 KiB')
      body += decoder.decode(bytes, { stream: true })
    }
    body += decoder.decode()
    JSON.parse(body)
    await this.instance.retire({ key, status: response.status, body })
    await this.instance.destroy()
    return new Response(body, { status: response.status, headers: { 'Content-Type': 'application/json' } })
  }
}
