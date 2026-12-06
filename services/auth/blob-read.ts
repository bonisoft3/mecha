/** A stored document's stable URL also opens in a new tab, where the device
 * cookie carries the account. Only the local auth service exchanges that cookie. */
export async function authorizeStoredDocument(
  req: Request, path: string,
  session: (request: Request) => Promise<Response>,
  allowed: (authorization: string, path: string) => Promise<boolean>,
): Promise<number> {
  if (!['GET', 'HEAD'].includes(req.method) || !/^\/blobs\/mecha-objects\/effects\/[a-f0-9]{64}\.pdf$/.test(path)) return 403;
  let authorization = req.headers.get('authorization');
  if (authorization === null) {
    const cookie = req.headers.get('cookie');
    if (!cookie) return 401;
    const headers = new Headers({ cookie });
    if (req.headers.has('host')) headers.set('host', req.headers.get('host')!);
    if (req.headers.has('origin')) headers.set('origin', req.headers.get('origin')!);
    const result = await session(new Request(new URL('/auth/session', req.url), { method: 'POST', headers }));
    if (!result.ok) { await result.body?.cancel(); return result.status; }
    const data = await result.json() as { token: string };
    authorization = 'Bearer ' + data.token;
  }
  return await allowed(authorization, path) ? 200 : 403;
}
