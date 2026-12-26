// Shared Zoho Inventory API client: OAuth token exchange, an authenticated fetch wrapper, and
// cached warehouse/bin-name lookups. Used by the manual CLI script (zoho-sync.mjs) and the web
// app's "Create Opening Stock" endpoint (index.js) so neither reimplements Zoho's pagination.
export function createZohoClient(env = process.env) {
  const {
    ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_ORG_ID,
    ZOHO_API_DOMAIN = 'https://www.zohoapis.com', ZOHO_ACCOUNTS_DOMAIN = 'https://accounts.zoho.com',
  } = env;

  // Railway's network can leave a fetch() to Zoho hanging with no error at all if the endpoint
  // never responds; every call here gets a hard deadline so a stuck request fails loudly instead
  // of hanging the whole HTTP request (and the client's connection) indefinitely.
  const FETCH_TIMEOUT_MS = 20000;
  async function fetchWithTimeout(url, opts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(url, { ...opts, signal: controller.signal });
    } catch (ex) {
      if (ex.name === 'AbortError') throw new Error(`Timed out after ${FETCH_TIMEOUT_MS}ms calling ${url}`);
      throw ex;
    } finally {
      clearTimeout(timer);
    }
  }

  let token = null;
  async function getAccessToken(forceRefresh = false) {
    if (token && !forceRefresh) return token;
    console.log('[zoho] fetching access token...');
    const res = await fetchWithTimeout(`${ZOHO_ACCOUNTS_DOMAIN}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: ZOHO_REFRESH_TOKEN, client_id: ZOHO_CLIENT_ID,
        client_secret: ZOHO_CLIENT_SECRET, grant_type: 'refresh_token',
      }),
    });
    const json = await res.json();
    if (!json.access_token) throw new Error(`Zoho auth failed: ${JSON.stringify(json)}`);
    console.log('[zoho] access token obtained');
    return (token = json.access_token);
  }

  // Zoho Inventory caps an organization at 100 API requests/minute (HTTP 429 once exceeded) —
  // easy to hit when a warehouse push fans out many items' worth of calls, especially across many
  // /api/create-opening-stock page requests in a row with no gap between them. Every call (first
  // attempt and retry alike) passes through one shared, process-wide pacer below before it's sent,
  // so concurrent items and separate HTTP requests all draw from the same real budget instead of
  // each independently discovering the limit via 429 and racing their own retries against it.
  // Retries a 429 with exponential backoff (1s, 2s, 4s, 8s) as a second line of defense for whatever
  // the pacer doesn't catch (another process/person hitting the same org), since the limit is
  // time-based and almost always clears within a few seconds. A 401 forces one fresh token fetch and
  // retry — relevant once a client instance is reused across many requests over its process lifetime
  // (see index.js, which creates the client once at module load, not per request) and its access
  // token eventually expires.

  // Paced to 80/min, not the real 100/min cap, so this client alone never eats the whole budget —
  // leaves headroom for the Zoho web UI or another service (e.g. inventory-api) hitting the same org
  // at the same time. A plain sliding-window queue: before sending, drop any sent-timestamp older
  // than 60s, then wait until there's room for one more if already at the cap.
  const RATE_WINDOW_MS = 60000;
  const RATE_MAX_PER_WINDOW = 80;
  const sentTimestamps = [];
  let gateQueue = Promise.resolve();
  function rateGate() {
    const run = gateQueue.then(async () => {
      while (true) {
        const now = Date.now();
        while (sentTimestamps.length && now - sentTimestamps[0] >= RATE_WINDOW_MS) sentTimestamps.shift();
        if (sentTimestamps.length < RATE_MAX_PER_WINDOW) { sentTimestamps.push(now); return; }
        const waitMs = RATE_WINDOW_MS - (now - sentTimestamps[0]) + 25;
        await new Promise((r) => setTimeout(r, Math.max(waitMs, 25)));
      }
    });
    // Keep the queue chain alive even if this particular caller's wait throws for some other
    // reason, so one failure can't wedge every call after it waiting on a broken promise forever.
    gateQueue = run.catch(() => {});
    return run;
  }

  const RATE_LIMIT_RETRIES = 4;
  async function call(path, opts = {}, attempt = 0, triedRefresh = false) {
    const t = await getAccessToken();
    const url = `${ZOHO_API_DOMAIN}${path}${path.includes('?') ? '&' : '?'}organization_id=${ZOHO_ORG_ID}`;
    await rateGate();
    console.log(`[zoho] -> ${opts.method || 'GET'} ${path}`);
    const res = await fetchWithTimeout(url, {
      ...opts,
      headers: { Authorization: `Zoho-oauthtoken ${t}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    console.log(`[zoho] <- ${res.status} ${path}`);
    if (res.status === 401 && !triedRefresh) {
      await getAccessToken(true);
      return call(path, opts, attempt, true);
    }
    if (res.status === 429) {
      if (attempt >= RATE_LIMIT_RETRIES) throw new Error(`Zoho API rate-limited on ${path} after ${RATE_LIMIT_RETRIES} retries.`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      return call(path, opts, attempt + 1, triedRefresh);
    }
    const json = await res.json();
    if (json.code !== 0) throw new Error(`Zoho API error on ${path}: ${JSON.stringify(json)}`);
    return json;
  }

  // Caches so a multi-item run doesn't refetch Zoho's warehouse/bin lists for every single item.
  const locationCache = new Map(); // warehouse name -> location_id
  const storageCacheByLocation = new Map(); // location_id -> Map(bin name -> storage_id)
  const zoneCacheByLocation = new Map(); // location_id -> Map(zone name -> zone_id)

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
        for (const s of storage_locations) map.set(String(s.name || '').trim().toLowerCase(), s.storage_id);
        hasMore = page_context.has_more_page;
        page += 1;
      }
      storageCacheByLocation.set(locationId, map);
    }
    return storageCacheByLocation.get(locationId).get(String(binName || '').trim().toLowerCase());
  }

  async function resolveZoneId(locationId, zoneName) {
    if (!zoneCacheByLocation.has(locationId)) {
      const { storage_zones } = await call(`/inventory/v1/storagezones?location_id=${locationId}`);
      const map = new Map();
      for (const z of storage_zones) map.set(z.zone_name, z.zone_id);
      zoneCacheByLocation.set(locationId, map);
    }
    return zoneCacheByLocation.get(locationId).get(zoneName);
  }

  // Creates a bin that counting typed in but Zoho doesn't have yet, under the given (already-existing)
  // zone — only ever called at the moment of an actual Zoho push (never during a dry-run preview), so
  // a real resource is only created once someone has actually chosen to commit.
  async function createStorageLocation(locationId, zoneId, name) {
    const { storage_location } = await call('/inventory/v1/storagelocations', {
      method: 'POST',
      body: JSON.stringify({ storage_zone_id: zoneId, location_id: locationId, name }),
    });
    const storageId = storage_location?.storage_id;
    // Remembered immediately so a second bin_counts row for this same new bin name, later in the
    // same run, resolves straight from cache instead of trying to create a duplicate.
    if (storageId) {
      if (!storageCacheByLocation.has(locationId)) storageCacheByLocation.set(locationId, new Map());
      storageCacheByLocation.get(locationId).set(String(name || '').trim().toLowerCase(), storageId);
    }
    return storageId;
  }

  // A bin typed in during counting that doesn't exist in Zoho yet is common (the app lets counters
  // add one on the spot — see "+ Add bin location" in ItemChecker.html) and must never just silently
  // drop that bin's quantity from the pushed total. Resolves an existing bin normally; for a new one,
  // creates it under the zone matching the item's Category during a real commit, or reports it as
  // "would create" during a dry-run preview (never creates a real Zoho resource just from a preview).
  // Returns { storageId, zoneName, created, pending } — storageId is only null when pending (preview)
  // or when the zone itself doesn't exist in Zoho at all (shouldn't normally happen).
  async function resolveOrCreateStorage(locationId, zoneName, binName, commit) {
    const existing = await resolveStorageId(locationId, binName);
    if (existing) return { storageId: existing, zoneName, created: false, pending: false };
    const zoneId = await resolveZoneId(locationId, zoneName);
    if (!zoneId) return { storageId: null, zoneName, created: false, pending: false, noZone: true };
    if (!commit) return { storageId: null, zoneName, created: true, pending: true };
    const storageId = await createStorageLocation(locationId, zoneId, binName);
    return { storageId, zoneName, created: true, pending: false };
  }

  async function findItemBySku(sku) {
    const s = String(sku || '').trim();
    if (!s) return null;
    const found = await call(`/inventory/v1/items?sku=${encodeURIComponent(s)}`);
    const list = found.items || [];
    return list.find((i) => String(i.sku || '').trim().toLowerCase() === s.toLowerCase()) || null;
  }

  async function listItemStorages(locationId, itemId) {
    const out = [];
    let page = 1, hasMore = true;
    while (hasMore) {
      const r = await call(
        `/inventory/v1/storagelocations?location_id=${locationId}&item_id=${itemId}&per_page=200&page=${page}`);
      for (const s of (r.storage_locations || [])) {
        const qty = Number(s.balance_quantity || 0);
        if (qty > 0) out.push({ storage_id: s.storage_id, name: s.name, qty });
      }
      hasMore = Boolean(r.page_context?.has_more_page);
      page += 1;
    }
    return out;
  }

  async function enableBinTracking(zohoItemId) {
    return call(`/inventory/v1/items/${zohoItemId}`, {
      method: 'PUT',
      body: JSON.stringify({ is_storage_location_enabled: true }),
    });
  }

  async function pushOpeningStock(zohoItemId, locOrLocations) {
    const list = Array.isArray(locOrLocations) ? locOrLocations : [locOrLocations];
    const locations = list.map(({ locationId, initialStock, rate, storages }) => {
      const loc = { location_id: locationId, initial_stock: String(initialStock), initial_stock_rate: String(rate) };
      if (storages && storages.length) loc.storages = storages;
      return loc;
    });
    const body = { locations };
    const result = await call(`/inventory/v1/variants/${zohoItemId}/openingstock`, { method: 'PUT', body: JSON.stringify(body) });
    return { body, result };
  }

  return {
    call, resolveLocationId, resolveStorageId, resolveZoneId, createStorageLocation,
    resolveOrCreateStorage, findItemBySku, listItemStorages, enableBinTracking, pushOpeningStock,
  };
}
