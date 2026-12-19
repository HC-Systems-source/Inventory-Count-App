// Machine-to-machine HTTP client for the sibling Inventory Subsystem (`inventory-api`).
// Both services run inside the same Railway project (`inventory-subsystem`), so
// INVENTORY_SUBSYSTEM_URL can point to Railway's private URL (e.g. http://inventory-api.railway.internal:3000)
// or the public HTTPS domain, authenticated with the shared SUBSYSTEM_SECRET header.
export function createSubsystemClient(env = process.env) {
  const baseUrl = String(env.INVENTORY_SUBSYSTEM_URL || '').trim().replace(/\/+$/, '');
  const secret = String(env.INVENTORY_SUBSYSTEM_SECRET || env.SUBSYSTEM_SECRET || '').trim();
  const publicUrl = String(env.INVENTORY_SUBSYSTEM_PUBLIC_URL || baseUrl).trim().replace(/\/+$/, '');

  function isConfigured() {
    return Boolean(baseUrl && secret.length >= 16);
  }

  async function call(path, opts = {}) {
    if (!isConfigured()) {
      throw new Error('Inventory Subsystem integration is not configured (set INVENTORY_SUBSYSTEM_URL and SUBSYSTEM_SECRET).');
    }
    const res = await fetch(`${baseUrl}/api/system${path}`, {
      ...opts,
      signal: opts.signal || AbortSignal.timeout(opts.timeoutMs || 90000),
      headers: {
        'x-subsystem-secret': secret,
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok) {
      const err = new Error(json.error || `Inventory Subsystem error (${res.status}) on ${path}`);
      err.status = res.status;
      err.details = json.details;
      throw err;
    }
    return json;
  }

  return {
    isConfigured,
    publicUrl,
    getMeta: () => call('/inventory-count/meta'),
    stockSnapshot: (warehouseName, skus) => call('/inventory-count/stock-snapshot', {
      method: 'POST',
      body: JSON.stringify({ warehouse_name: warehouseName, skus }),
    }),
    createIa: (payload) => call('/inventory-count/create-ia', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  };
}
