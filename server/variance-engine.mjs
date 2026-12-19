// Pure Cycle Count / End-of-Month Count variance, live drift check, cross-warehouse
// IA-1 warning detector, and whole-item batching helper.
// Kept pure (no DB/HTTP side effects) so every rule can be unit-tested exhaustively.
import { warehouseHasBins } from './bin-zones.mjs';

const norm = (s) => String(s || '').trim();
const normKey = (s) => norm(s).toLowerCase();

/**
 * Computes categorized variance buckets for a Cycle Count or End-of-Month Count session.
 *
 * @param {object} params
 * @param {object} params.session               Count session row ({ id, mode, warehouse_scope })
 * @param {Array}  params.itemsWithBins         Items that have submitted bin_counts in this session
 * @param {Array}  params.baselines             Optional session_baselines rows captured earlier
 * @param {object} params.liveSnapshot          Response from Inventory-Subsystem /stock-snapshot
 * @param {Array}  params.otherOpenVariances    Optional [{ sku, warehouse, delta, session_name }] from other open sessions (for IA-1 warning)
 * @param {boolean} [params.includeDrifted]     If true, includes drifted lines in `ready` (using live stock) instead of holding them out
 */
export function computeSessionVariance({
  session,
  itemsWithBins = [],
  baselines = [],
  liveSnapshot = { items: [], missing_skus: [], failed_skus: [] },
  otherOpenVariances = [],
  includeDrifted = false,
}) {
  const warehouse = norm(session.warehouse_scope);
  const hasBins = liveSnapshot?.warehouse?.bin_tracked !== undefined
    ? Boolean(liveSnapshot.warehouse.bin_tracked)
    : warehouseHasBins(warehouse);

  // Index live snapshot by lowercase SKU
  const liveBySku = new Map();
  for (const row of liveSnapshot.items || []) {
    if (row.requested_sku) liveBySku.set(normKey(row.requested_sku), row);
    if (row.sku) liveBySku.set(normKey(row.sku), row);
  }
  const failedSkuMap = new Map();
  for (const f of liveSnapshot.failed_skus || []) failedSkuMap.set(normKey(f.sku), f.error);

  // Optional full list of Zoho bins for this warehouse (returned by /stock-snapshot) so we can
  // resolve zoho_storage_id even for 0-balance bins AND flag non-existent Zoho bins in Preview.
  const whBinByName = new Map();
  const hasWhBinCatalog = Array.isArray(liveSnapshot.warehouse_bins) && liveSnapshot.warehouse_bins.length > 0;
  for (const wb of liveSnapshot.warehouse_bins || []) {
    whBinByName.set(normKey(wb.bin_name), wb);
  }

  // Index baselines by sku|bin (lowercase)
  const baselineByKey = new Map();
  for (const b of baselines) {
    const k = `${normKey(b.sku)}|${hasBins ? normKey(b.bin_location) : ''}`;
    baselineByKey.set(k, b);
  }

  // Index other open sessions' deltas by lowercase SKU for IA-1 cross-warehouse detection
  const otherBySku = new Map();
  for (const o of otherOpenVariances) {
    if (!o.sku || !o.delta || normKey(o.warehouse) === normKey(warehouse)) continue;
    const k = normKey(o.sku);
    if (!otherBySku.has(k)) otherBySku.set(k, []);
    otherBySku.get(k).push(o);
  }

  const ready = [];
  const zeroVariance = [];
  const drifted = [];
  const mismatched = [];
  const manual = [];
  const skipped = [];
  const alreadyExported = [];
  const crossWarehouseWarnings = [];
  const binTransferCandidates = [];
  const countedKeys = new Set();

  for (const item of itemsWithBins) {
    const tag = { id: item.id, sku: item.sku, item_name: item.item_name };
    const bins = Array.isArray(item.bins) ? item.bins : [];

    // 1. Manual items cannot be matched reliably until added to Zoho
    if (item.source === 'manual') {
      manual.push({ ...tag, bins });
      continue;
    }

    // 2. Any mismatch on any submitted row holds the whole item out
    const hasMismatch = bins.some(
      (b) => b.counter_count == null || b.verifier_count == null || Number(b.counter_count) !== Number(b.verifier_count),
    );
    if (hasMismatch) {
      mismatched.push({ ...tag, bins });
      continue;
    }

    // 3. Separate already-posted rows from unposted rows
    const unposted = bins.filter((b) => !b.adjustment_export_id);
    const posted = bins.filter((b) => Boolean(b.adjustment_export_id));
    if (posted.length) {
      alreadyExported.push({ ...tag, count: posted.length, export_ids: [...new Set(posted.map((b) => b.adjustment_export_id))] });
    }
    if (!unposted.length) continue;

    // 4. Live Zoho lookup check
    const skuKey = normKey(item.sku);
    if (failedSkuMap.has(skuKey)) {
      skipped.push({ ...tag, reason: `Zoho lookup failed: ${failedSkuMap.get(skuKey)}` });
      continue;
    }
    const live = liveBySku.get(skuKey);
    if (!live) {
      skipped.push({ ...tag, reason: 'SKU not found in Zoho.' });
      continue;
    }

    // Group unposted submitted rows by bin (for bin-tracked warehouses) or warehouse-level (for Speaker)
    const grouped = new Map();
    for (const b of unposted) {
      const binName = hasBins ? norm(b.bin_location) : '';
      const gk = normKey(binName);
      const rawCount = Number(b.verifier_count) || 0;
      const forRelease = b.commitment_type === 'for_release'
        ? Math.min(rawCount, Math.max(0, Number(b.commitment_qty) || 0))
        : 0;
      const netCount = rawCount - forRelease;
      const cur = grouped.get(gk) || {
        bin_location: binName,
        counted_qty: 0,
        for_release_qty: 0,
        net_counted_qty: 0,
        bin_count_ids: [],
        counter_names: new Set(),
        verifier_names: new Set(),
      };
      cur.counted_qty += rawCount;
      cur.for_release_qty += forRelease;
      cur.net_counted_qty += netCount;
      cur.bin_count_ids.push(b.id);
      if (b.counter_name) cur.counter_names.add(b.counter_name);
      if (b.verifier_name) cur.verifier_names.add(b.verifier_name);
      grouped.set(gk, cur);
    }

    // Index live Zoho bin quantities for this item
    const liveBinByName = new Map();
    for (const lb of live.bins || []) {
      liveBinByName.set(normKey(lb.bin_name), lb);
    }

    const itemReadyLines = [];

    for (const g of grouped.values()) {
      const binKey = hasBins ? normKey(g.bin_location) : '';
      countedKeys.add(`${skuKey}|${binKey}`);

      if (hasBins && !g.bin_location) {
        skipped.push({ ...tag, reason: `${warehouse} is bin-tracked: one or more entries have a blank Bin Location.` });
        continue;
      }

      const liveBin = hasBins ? liveBinByName.get(binKey) : null;
      const whBin = hasBins && hasWhBinCatalog ? whBinByName.get(binKey) : null;
      if (hasBins && hasWhBinCatalog && !whBin && !liveBin) {
        skipped.push({ ...tag, reason: `Bin "${g.bin_location}" does not exist in Zoho under ${warehouse}. Create it in Zoho first.` });
        continue;
      }
      const liveQty = hasBins
        ? (liveBin ? Number(liveBin.qty || 0) : 0)
        : Number(live.stock_on_hand || 0);

      const baseRow = baselineByKey.get(`${skuKey}|${binKey}`);
      const baselineQty = baseRow ? Number(baseRow.system_qty || 0) : null;
      const hasDrift = baselineQty !== null && baselineQty !== liveQty;

      const systemQty = liveQty;
      const delta = g.net_counted_qty - systemQty;

      const line = {
        item_id: item.id,
        zoho_item_id: live.zoho_item_id,
        sku: item.sku,
        item_name: item.item_name || live.item_name,
        warehouse,
        bin_location: g.bin_location,
        zoho_storage_id: (liveBin && liveBin.storage_id) || (whBin && whBin.storage_id) || '',
        baseline_qty: baselineQty,
        system_qty: systemQty,
        counted_qty: g.counted_qty,
        for_release_qty: g.for_release_qty,
        net_counted_qty: g.net_counted_qty,
        delta,
        unit_cost: Number(live.unit_cost || 0),
        missing_cost: delta > 0 && Number(live.unit_cost || 0) <= 0,
        committed_stock: Number(live.committed_stock || 0),
        bin_count_ids: g.bin_count_ids,
        counter_names: [...g.counter_names],
        verifier_names: [...g.verifier_names],
        drifted: hasDrift,
        ia1_warning: false,
      };

      if (hasDrift && !includeDrifted) {
        drifted.push({
          ...line,
          reason: `Stock moved during count (snapshot: ${baselineQty}, live Zoho: ${liveQty}).`,
        });
        continue;
      }

      if (delta === 0) {
        zeroVariance.push(line);
        continue;
      }

      // Cross-warehouse IA-1 disguised transfer warning
      const others = otherBySku.get(skuKey) || [];
      const opposite = others.filter((o) => Math.sign(o.delta) === -Math.sign(delta));
      if (opposite.length) {
        line.ia1_warning = true;
        crossWarehouseWarnings.push({
          sku: item.sku,
          item_name: line.item_name,
          warehouse,
          bin_location: line.bin_location,
          delta,
          opposite,
          message: `Opposite variance in another warehouse (${opposite.map((o) => `${o.warehouse}: ${o.delta > 0 ? '+' : ''}${o.delta}`).join(', ')}) — Inventory Subsystem IA-1 may block this as a Disguised Transfer.`,
        });
      }

      ready.push(line);
      itemReadyLines.push(line);
    }

    // Detect same-warehouse bin relocation (e.g. -5 in Bin A, +5 in Bin B -> net warehouse delta = 0)
    if (hasBins && itemReadyLines.length >= 2) {
      const netSum = itemReadyLines.reduce((acc, l) => acc + l.delta, 0);
      const hasPos = itemReadyLines.some((l) => l.delta > 0);
      const hasNeg = itemReadyLines.some((l) => l.delta < 0);
      if (hasPos && hasNeg && netSum === 0) {
        binTransferCandidates.push({
          sku: item.sku,
          item_name: item.item_name,
          warehouse,
          moves: itemReadyLines.map((l) => ({ bin_location: l.bin_location, delta: l.delta })),
        });
      }
    }
  }

  // EOM Count only: list baseline items with system_qty > 0 that were NOT counted yet (warning only, never auto-zeroed!)
  const uncountedWithStock = [];
  if (session.mode === 'eom_count') {
    for (const b of baselines) {
      if (Number(b.system_qty || 0) <= 0) continue;
      const k = `${normKey(b.sku)}|${hasBins ? normKey(b.bin_location) : ''}`;
      if (!countedKeys.has(k)) {
        uncountedWithStock.push({
          sku: b.sku,
          warehouse: b.warehouse,
          bin_location: b.bin_location,
          system_qty: Number(b.system_qty),
        });
      }
    }
  }

  ready.sort((a, b) => a.item_name.localeCompare(b.item_name) || a.bin_location.localeCompare(b.bin_location));

  return {
    warehouse,
    has_bins: hasBins,
    ready,
    zeroVariance,
    drifted,
    mismatched,
    manual,
    skipped,
    alreadyExported,
    crossWarehouseWarnings,
    binTransferCandidates,
    uncountedWithStock,
  };
}

/**
 * Packs variance lines into batches of at most `maxLinesPerBatch` (<= 100) while NEVER
 * splitting the same SKU across two batches (prevents Inventory-Subsystem IA-4-PENDING
 * from blocking Batch 2 because Batch 1 is still pending for the same item/warehouse).
 */
export function packWholeItemBatches(lines = [], maxLinesPerBatch = 50) {
  const cap = Math.max(1, Math.min(100, Number(maxLinesPerBatch) || 50));
  const groups = new Map();
  for (const l of lines) {
    const k = normKey(l.sku || l.zoho_item_id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }

  const batches = [];
  let current = [];
  for (const grp of groups.values()) {
    if (grp.length > cap) {
      // Edge case: one SKU spans more than `cap` bins — flush current batch and slice up to 100.
      if (current.length) { batches.push(current); current = []; }
      for (let i = 0; i < grp.length; i += 100) batches.push(grp.slice(i, i + 100));
      continue;
    }
    if (current.length + grp.length > cap) {
      batches.push(current);
      current = [];
    }
    current.push(...grp);
  }
  if (current.length) batches.push(current);
  return batches;
}
