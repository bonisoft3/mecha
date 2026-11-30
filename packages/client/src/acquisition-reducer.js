export default ({ context, event }) => {
  if (event.type === 'seal') {
    if (!Number.isSafeInteger(event.epoch) || event.epoch < 0 || new Set(event.members.map(m => m.id)).size !== event.members.length ||
      event.members.some(m => !Number.isSafeInteger(m.id) || m.id < 0 || (m.limit !== null && (!Number.isSafeInteger(m.limit) || m.limit < 1 || m.limit > 4096)) || (m.orderKey !== undefined && typeof m.orderKey !== 'string'))) throw new Error('invalid wave membership');
    const groups = [];
    for (const bounded of [false, true]) {
      const buckets = new Map();
      for (const row of event.members) {
        if ((row.limit !== null) !== bounded) continue;
        const key = bounded ? (row.orderKey ?? '') : '';
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, bucket = []);
        bucket.push(row);
      }
      for (const bucket of buckets.values()) {
        let members = [], limit = 0;
        for (const row of bucket) {
          if (members.length === 64 || (bounded && limit + row.limit > 4096)) {
            groups.push({ members, limit: bounded ? limit : null }); members = []; limit = 0;
          }
          members.push(row.id); limit += row.limit ?? 0;
        }
        if (members.length) groups.push({ members, limit: bounded ? limit : null });
      }
    }
    const requests = groups.map((group, index) => ({ ...group, id: index + 1, primary: true, state: 'pending' }));
    return { epoch: event.epoch, members: event.members, canceled: [], requests, effects: requests.map(request => ({ kind: 'fetch', request })) };
  }
  if (event.type === 'cancel') {
    const owner = [...context.requests].reverse().find(r => r.members.includes(event.id));
    return !owner || owner.state !== 'pending' || context.canceled.includes(event.id) ? { ...context, effects: [] } : {
      ...context, canceled: [...context.canceled, event.id], effects: [{ kind: 'cancel', id: event.id }],
    };
  }
  if (event.type !== 'receipt' && event.type !== 'failure') throw new Error(`unknown wave event ${event.type}`);
  if (event.type === 'receipt' && ((event.count !== null && (!Number.isSafeInteger(event.count) || event.count < 0)) || !Number.isSafeInteger(event.generation) || event.generation < 0)) throw new Error('invalid applied receipt');
  const request = context.requests.find(r => r.id === event.request);
  if (!request || request.state !== 'pending') return { ...context, effects: [] };
  const requests = context.requests.map(r => r.id === request.id ? { ...r, state: event.type === 'failure' ? 'failed' : 'complete' } : r);
  const effects = [];
  const active = request.members.filter(id => !context.canceled.includes(id));
  const exhausted = request.limit === null || (event.count !== null && event.count < request.limit);
  if (event.type === 'failure') effects.push(...active.map(id => ({ kind: 'reject', id, request: request.id })));
  else if (request.primary && context.epoch === event.generation && exhausted) {
    effects.push(...active.map(id => ({ kind: 'resolve', id })));
  } else if (request.primary && request.members.length > 1 && request.limit !== null) {
    for (const id of active) {
      const child = { id: requests.length + 1, members: [id], limit: context.members.find(m => m.id === id).limit, primary: false, state: 'pending' };
      requests.push(child); effects.push({ kind: 'fetch', request: child });
    }
  } else effects.push(...active.map(id => ({ kind: 'resolve', id })));
  return { ...context, requests, effects };
}
