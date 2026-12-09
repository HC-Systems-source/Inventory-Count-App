# Inventory Count Tool: Requirements Handoff

**From:** HomeCartel Zoho Migration project
**For:** the project building the inventory count tool
**Date:** 2026-12-09

> **Implementation status (2026-12-09):** the tool (`ItemChecker.html` + `server/` + `web/`, deployed on
> Railway) now implements the section 3 counting rule as a per-bin **"+ Commitment"** field: **Reserved
> for SO** (counted qty stays in Opening Stock, SO# recorded for the section 7.2/7.3 checks) and **For
> Release** (held back out of the Zoho Opening Balance export). This answers the `FOR_RELEASE` row of the
> section 10 open-decisions table with option (a) — left out of Opening Stock, no special SO created.
> `RETURNED`, `DAMAGED`/`DISPLAY`/`DEMO`, bin-level vs warehouse-level counting, and the opening-stock
> value/cost-basis column are still open — see section 10. See `HISTORY.md`'s 2026-12-09 entry for the
> full list of changes.

---

## 1. Context

HomeCartel is moving to a **new Zoho Inventory + Zoho Books org**, "Home Cartel 2.0" (org ID 945405575). The old org's stock figures are inaccurate.

Zoho support confirmed the approach: **stock in the new org does not come from the old org. It comes only from a physical count.** The count is imported once as **Opening Stock**. After that, all corrections go through **Inventory Adjustments**, never a second Opening Stock import.

The count tool must produce a verified count that can be turned into the Zoho **Opening Stock import file**. It also has to support the checks described below.

---

## 2. Key facts

| Item | Value |
| --- | --- |
| Warehouses | **Banawe, Baesa, Speaker**. All three are counted on **one cutover date**. |
| Bins | Speaker already has bins in the old org. Banawe and Baesa have bins too. **Open decision:** count at warehouse level or at bin level (see section 9). |
| Items in the new org | 49,066 items, all already imported with no stock (Stock On Hand = 0 for all) |
| Items to count | **48,667** items with `Track Inventory = true` / `Item Type = Inventory` |
| Items NOT to count | 399 non-tracked items (`Item Type` = Sales or Sales and Purchases, including services) |
| Item key | **SKU** is the main key; Shopify matching also depends on it. The Zoho **Item ID** is unique and safest for the import file. |
| Item scope | Lighting fixtures and services only |
| Stock tracking | Stock goes down at **Shipment**, not at Package or Invoice (Physical Stock mode). Confirm this in the new org settings. |

### Item master to load into the tool

From the migration project:

```
Migration Plan\Working-Items\Cleaned\Update from 2.0\Item00_from_Zoho.2.0_updated.csv   (25,000 items)
Migration Plan\Working-Items\Cleaned\Update from 2.0\Item01_from_Zoho.2.0_updated.csv   (24,066 items)
```

These are the new-org export, with corrected categories and brands. Useful columns:

- `Item ID`, `Item Name`, `SKU`, `CF.Standardized SKU`
- `Category Name`, `Parent Category`, `Brand`
- `Product Type`, `Item Type`, `Track Inventory`, `Status`
- `Unit`, `Purchase Price`

The format is CSV with UTF-8 BOM, LF line endings, and multi-line quoted descriptions. For the final run, re-export from Zoho on the count date so the list is current.

### Known data issues the tool must handle

| Issue | Count | Effect on counting |
| --- | ---: | --- |
| Items with **blank SKU** | 118 | Cannot be looked up by SKU. Match by Item ID or name, and flag them. |
| **Duplicate SKU** values | 14 SKUs | A SKU scan may match more than one item. The tool must ask which item. |
| Blank `CF.Standardized SKU` | 8,631 | Do not rely on Standardized SKU as the only key. |
| Inactive items | 204 | Still count them if they are physically there. Flag them for review. |

---

## 3. The main counting rule

> **Count everything that is physically in the warehouse, including items that are already sold but not yet shipped (committed to a sales order).**

Here is why. In Zoho:

- **Opening Stock** becomes **Stock on Hand**.
- Open sales orders are **re-raised** in the new org after the Opening Stock import. They **commit** stock but do not remove it.
- **Available for Sale** = Stock on Hand − Committed.
- Stock on Hand only goes down when the order is **shipped**.

Example: 10 pcs are on the shelf, and 3 are reserved for a customer.

| | Reserved items counted (✅ correct) | Reserved items NOT counted (❌) |
| --- | ---: | ---: |
| Opening Stock | 10 | 7 |
| Re-raised SO commits | 3 | 3 |
| Available for Sale | **7** | **4** (3 short) |
| After the SO ships | 7, matches the shelf | 4, but 7 are on the shelf |

If the reserved items are not counted, they are deducted twice.

**Instructions for counters:** count items that are set aside, boxed, labelled with a customer's name, or sitting in the packing or staging area. People often skip these because they are "already sold".

---

## 4. Special cases the tool should capture

Each counted line should carry a **status tag**, so these cases can be separated later.

| Status tag | What it is | In Opening Stock? |
| --- | --- | --- |
| `NORMAL` | Free stock on the shelf | ✅ Yes |
| `RESERVED` | Set aside for an open SO, not yet shipped. Record the **old SO number**. | ✅ Yes. The SO is re-raised and commits it again. |
| `PACKED` | Packed for an SO, not yet shipped | ✅ Yes. Packages are not migrated, so the SO is re-raised and re-packed. |
| `FOR_RELEASE` | Already **shipped and/or invoiced in the old org**, but the customer has not picked it up or received it yet | ⚠️ **Needs a decision** (section 9). Recommended: **not** in Opening Stock. Keep it on a separate "For Release" list. |
| `RETURNED` | Customer return physically received | ✅ Yes, if it is sellable. Flag damaged items for a decision. |
| `DAMAGED` / `DISPLAY` / `DEMO` | Not sellable as new | ⚠️ Needs a business decision on how to treat it. The tool should keep these separate from `NORMAL`. |

> **Watch out:** in the old org, a package must only be marked **shipped** if the goods really left. If it is marked shipped while the goods are still on the shelf, they get counted but nothing reserves them, so they show as available and can be sold twice. The tool should help find these (check 7.3).

---

## 5. Data each count line should record

| Field | Required | Notes |
| --- | :---: | --- |
| Count session / date | ✅ | One cutover date for all warehouses |
| Warehouse | ✅ | Banawe / Baesa / Speaker |
| Bin | Depends on decision | Required if bin-level is chosen |
| Item ID | ✅ | Resolved from the item master |
| SKU, Item Name | ✅ | For display and checking |
| Counted Qty | ✅ | **Total physically present**, including reserved and packed items |
| Status tag | ✅ | See section 4. One item can be split across several lines with different tags. |
| Reserved Qty + old SO # | If reserved or packed | For the SO check in 7.2 |
| Counter name, timestamp | ✅ | For audit |
| Recount / verified by | Recommended | For high-value or high-movement items (spot check) |
| Notes | — | Free text |

---

## 6. Other inputs the tool should accept

**Open sales order lines from the old org.** These are exported before the freeze, one row per item line, with:

- SO number, SO date, customer, status, warehouse
- item SKU
- ordered qty, packed qty, shipped qty, invoiced qty
- **remaining qty to re-raise**
- expected shipment date, reference (e.g. the Shopify order no.), notes

SO types used by the migration project:

| Type | Description |
| --- | --- |
| A | New SO, nothing done yet |
| B | Partially fulfilled |
| C | Packed, not shipped |
| D | Shipped, not invoiced |
| E | Partially invoiced |
| F | Draft |
| G | Backorder waiting on a PO |
| H | Closed, void or cancelled (not migrated) |

Only the **remaining (unshipped) qty** of types A, B, C, E and G is re-raised.

---

## 7. Checks the tool should run

### 7.1 Count completeness

- Every tracked item: counted, or confirmed as zero. Report the items not yet counted per warehouse.
- Unknown items found on the shelf (no SKU match, or a blank-SKU item): flag them for the migration team.

### 7.2 Reserved stock vs counted stock (per SKU, per warehouse)

```
sum(remaining qty of SOs to re-raise)  <=  Counted Qty (NORMAL + RESERVED + PACKED)
```

If the SO quantity is larger, the goods are either missing or the order is really a backorder (type G). List these for review.

### 7.3 Reserved tags vs the SO list

- A `RESERVED` or `PACKED` line whose SO # is **not** in the open SO list may have been marked shipped or closed in the old org while the goods are still there. Flag it (see the warning in section 4).
- An open SO with no reserved stock found: check whether it is a backorder.

### 7.4 Final reconciliation

The Opening Stock imported per warehouse must **exactly equal** the verified count sheets. This is also the stock line of the migration's final verification table.

---

## 8. Output: Opening Stock import file

- **Zoho path:** Items → ⋯ (More) → **Import Opening Stock**. Download Zoho's **sample file** from that screen, and use its **exact column names**; the migration project has not captured them yet.
- **One row per item per warehouse.** If bin-level is chosen, one row per item per warehouse per bin.
- **Fields:**
  - item (Item ID or SKU, whichever the sample file uses)
  - warehouse
  - bin (if used)
  - quantity
  - **opening stock value / rate per unit**. Which cost to use is still open; the item master has `Purchase Price`. Confirm with the accountant.
- **Quantity** = Counted Qty for tags `NORMAL + RESERVED + PACKED + RETURNED (sellable)`. Other tags depend on the decisions in section 9.
- **Leave out** non-tracked items and services.
- Zoho also has API endpoints to update and retrieve variant opening stock, if a direct push is preferred over a file. Test on a few items first.
- **Separate outputs:**
  - "For Release" list
  - Damaged / display list
  - Exceptions report (from section 7)

---

## 9. Order of work at cutover

1. Freeze the old org. No new transactions, and no shipping in the old org.
2. **Physical count** in all 3 warehouses, on one date.
3. Verify (spot checks and the checks in section 7).
4. **Import Opening Stock** into the new org.
5. Re-raise the open SOs and POs in the new org.
6. Only then turn on **Shopify Sync Stock**. If stock syncs before the SOs are re-raised, Shopify sees reserved items as available, which can cause overselling.

Nothing may ship between the count and step 5.

---

## 10. Open decisions that affect the tool

| Decision | Options | Effect on the tool |
| --- | --- | --- |
| Count level | Warehouse-level, or bin-level | Whether Bin is a required field, and how the output file is built |
| `FOR_RELEASE` items | (a) Leave them out of Opening Stock and release them without a new transaction (recommended), or (b) count them and create a special SO in the new org | Whether this tag goes into the Opening Stock quantity |
| Damaged / display / demo stock | Count as stock, a separate item, or write off | How these tags are handled in the output |
| Opening stock value | Purchase Price, or another cost basis | Value column in the output |
| Cutover date | Not yet set | Scheduling |
| Locations vs legacy warehouses in the new org | Not yet decided | Warehouse names and IDs in the output |

---

## 11. Reference documents in the migration project

- `homecartel-zoho-migration-plan.md`. Relevant sections:
  - **1.4** Warehouses and bins
  - **1.7a** Open SO types
  - **1.9** Count preparation
  - **2.3** Physical count → Opening Stock
- `checklist-migration.md`: sections **I** (Count preparation) and **M** (Physical count → Opening Stock)
- `Migration Plan\Update-from-2.0-Item-Upload.md`: the state of the item master and its category structure
