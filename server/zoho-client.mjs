// Shared Zoho Inventory API client: OAuth token exchange, an authenticated fetch wrapper, and
// cached warehouse/bin-name lookups. Used by the manual CLI script (zoho-sync.mjs) and the web
// app's "Create Opening Stock" endpoint (index.js) so neither reimplements Zoho's pagination.
export function createZohoClient(env = process.env) {
  const {
    ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_ORG_ID,
    ZOHO_API_DOMAIN = 'https://www.zohoapis.com', ZOHO_ACCOUNTS_DOMAIN = 'https://accounts.zoho.com',
  } = env;

  let token = null;
  async function getAccessToken() {
    if (token) return token;
    const res = await fetch(`${ZOHO_ACCOUNTS_DOMAIN}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: ZOHO_REFRESH_TOKEN, client_id: ZOHO_CLIENT_ID,
        client_secret: ZOHO_CLIENT_SECRET, grant_type: 'refresh_token',
      }),
    });
    const json = await res.json();
    if (!json.access_token) throw new Error(`Zoho auth failed: ${JSON.stringify(json)}`);
    return (token = json.access_token);
  }

  async function call(path, opts = {}) {
    const t = await getAccessToken();
    const url = `${ZOHO_API_DOMAIN}${path}${path.includes('?') ? '&' : '?'}organization_id=${ZOHO_ORG_ID}`;
    const res = await fetch(url, {
      ...opts,
      headers: { Authorization: `Zoho-oauthtoken ${t}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const json = await res.json();
    if (json.code !== 0) throw new Error(`Zoho API error on ${path}: ${JSON.stringify(json)}`);
    return json;
  }

  // Caches so a multi-item run doesn't refetch Zoho's warehouse/bin lists for every single item.
  const locationCache = new Map(); // warehouse name -> location_id
  const storageCacheByLocation = new Map(); // location_id -> Map(bin name -> storage_id)

  async function resolveLocationId(warehouseName) {
    if (locationCache.size === 0) {
      const { locations } = await call('/inventory/v1/locations');
      for (const loc of locations) locationCache.set(loc.location_name, loc.location_id);
    }
    return locationCache.get(warehouseName);
  }

  async function resolveStorageId(locationId, binName) {
    if (!storageCacheByLocation.has(locationId)) {
      // A warehouse can have hundreds of bins (ours has 265+ under HC WH3 BAESA) — the API caps
      // each page at 200, so a single unpaginated call silently misses later zones.
      const map = new Map();
      let page = 1, hasMore = true;
      while (hasMore) {
        const { storage_locations, page_context } = await call(
          `/inventory/v1/storagelocations?location_id=${locationId}&per_page=200&page=${page}`);
        for (const s of storage_locations) map.set(s.name, s.storage_id);
        hasMore = page_context.has_more_page;
        page += 1;
      }
      storageCacheByLocation.set(locationId, map);
    }
    return storageCacheByLocation.get(locationId).get(binName);
  }

  async function findItemBySku(sku) {
    const found = await call(`/inventory/v1/items?sku=${encodeURIComponent(sku)}`);
    return found.items?.[0] || null;
  }

  async function pushOpeningStock(zohoItemId, { locationId, initialStock, rate, storages }) {
    const body = { locations: [{ location_id: locationId, initial_stock: String(initialStock), initial_stock_rate: String(rate), storages }] };
    const result = await call(`/inventory/v1/variants/${zohoItemId}/openingstock`, { method: 'PUT', body: JSON.stringify(body) });
    return { body, result };
  }

  return { call, resolveLocationId, resolveStorageId, findItemBySku, pushOpeningStock };
}
