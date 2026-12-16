# History

Changes to Item Checker, newest first.

## 2026-12-16: Phone loads only items with stock, "Request Item", and a Zoho review check for manual items

- **Mobile catalog load scoped to items with stock** — the phone now pulls only the items already
  known to have stock (`stock_pool` column, backfilled once from which SKUs showed a nonzero Stock
  On Hand in the last Zoho export) instead of the whole ~49k-row catalog, cutting its cold-start
  "Loading database…" time and data usage to roughly 8% of before. A new item typed in via
  "+ Add Item" always starts in this set (it's being added because it was just physically found).
- **"Request Item" button** (phone, shown when a search comes up empty) — looks up the typed
  SKU/ItemRef against the *entire* catalog on the server (not just the phone's smaller loaded set),
  promotes a real hit into the loaded set, and opens it immediately, ready to count. Falls back to a
  broader Item Name/SKU/ItemRef search with a "Did you mean" picker when nothing matches exactly, and
  finally to "+ Add Item" (pre-filled with what was typed) if the item isn't in the catalog at all.
- **`STOCK_POOL_ENABLED`** Railway variable — a rollback switch that reverts every client back to the
  full catalog with no redeploy, in case something about the split needs to be turned off live.
- **Manual items reviewed against Zoho before anyone tries to push them** — the "Create Opening
  Stock" preview's "Manual items" list now looks each one up by SKU and flags it as found with a
  matching name, found but named differently in Zoho, or not found in Zoho at all. Manual items were
  already excluded from the automatic push; this just makes the human review that still has to
  happen faster, since a hand-typed SKU/name was read off a box, not confirmed against Zoho.
- **Removed 26 items across 14 case-insensitive duplicate-SKU groups** (e.g. `GENL-048-White` /
  `GENL-048-WHITE` / `GENL-048-white` — real, different wattage variants, not true duplicates) from
  the production catalog — checked against all 3 Shopify product exports first to see if Shopify's
  own SKU could resolve which one was "correct," but none of the 14 groups are listed on Shopify at
  all, so there was no canonical reference to go by. A backup of the removed rows was kept before
  deleting. Still unresolved in Zoho itself — if re-added, these SKUs need a real disambiguating
  suffix (e.g. wattage) rather than relying on letter-casing.

## 2026-12-15: Auto-created Zoho bins, reference photos, and a "Counted" tab

- **A bin typed in during counting that Zoho doesn't have yet is created there automatically** on an
  actual "Push to Zoho" (never during a dry-run preview) — under the zone matching the item's
  Category, confirmed to match Zoho's real zone names exactly (Chandelier, Wall Light, Pendant Light,
  Floor Lamp, Table Lamp, Ceiling Light, Default Zone, Receiving Zone, Package Zone). Previously a
  bin Zoho didn't recognize had its quantity silently dropped from the pushed Opening Stock. The
  "Create Opening Stock" dry-run preview now shows which bins would be created before it happens, and
  a confirmation step (with a note on how many new bins will be created) stands between dry-run and
  the real push.
- **Box Photo / Item Photo** — captured via "+ Add Item" (web and phone) or added/replaced later from
  the "Counted" tab's expanded row, stored as resized data: URLs. The phone never downloads existing
  photos as part of its catalog pull (the one field that could meaningfully bloat that payload across
  tens of thousands of rows) — it only knows a photo exists via `has_box_photo`/`has_item_photo`
  flags, shown as "Photo already set — choosing a new one replaces it." in the Add/Edit Item form.
- **New "Counted" tab** (web only) — every item with at least one bin_counts entry, regardless of
  status, so reviewing what's been touched so far doesn't mean scrolling past the full catalog in
  "All Items." Same click-to-expand bin breakdown, plus the item's photos.
- **New "Edit Item" button** on the Item Search card (web and phone) — there had been no way to reach
  the Edit Item form for an *existing* item at all ("+ Add Item" only ever created new ones); this was
  the blocking gap found while building the photo-replace flow above.

## 2026-12-14: Faster sync, hardware back button, and a "Create Opening Stock" button

- **Items/bin_counts sync versions split apart** — a bin count save no longer makes every device
  reload the whole item catalog; `sync_state` now tracks `items_version` and `bin_counts_version`
  separately, and the client only re-fetches/re-diffs/pushes whichever table actually changed. Updates
  now send only the fields that changed per row instead of the whole row, fixing a lost-update race
  between Counter and Verifier saving near-simultaneously. Added gzip compression on the API (the
  catalog JSON can run ~16MB uncompressed) and skipped rebuilding the "All Items" tab when it isn't on
  screen.
- **Android hardware back button**: steps back one level at a time (bin suggestions → modal → search →
  double-tap-to-exit) instead of Capacitor's default of exiting the app outright.
- **`zoho-sync.mjs`** (the CLI opening-stock pusher) now continues past a failed item instead of aborting
  the whole batch, prints a synced/skipped/failed summary, and pushes items with no Purchase Price set
  in Zoho using a placeholder rate of 1.00 instead of skipping them (Zoho rejects a write outright with a
  zero rate) — temporary, pending real Purchase Prices being set in Zoho. Its Zoho API code moved into a
  shared `zoho-client.mjs` module.
- **New "Create Opening Stock" button** (web app only) — pushes Opening Stock to Zoho via its API
  directly from the browser, for every item with a submitted bin count, excluding manually-added items
  and any item with a mismatched bin (the whole item is held out and flagged, not just that one bin).
  Opens into a dry-run preview — every Zoho lookup runs, nothing is written — showing what's ready to
  push plus the mismatched/manual/skipped/failed items, before a separate "Push to Zoho" click commits
  the real write. Backed by a new `/api/create-opening-stock` endpoint on the server.

## 2026-12-10: Item Category picker, web bin-entry lock, role-exclusivity guardrail

- **Add/Edit Item form gains a Category picker** (grouped by bin zone: Chandelier, Wall Light, Pendant
  Light, Floor Lamp, Table Lamp, Ceiling Light). There was previously no way to set Category from the app
  at all — items always fell back to showing bins from every zone in the Item Search tab's Bin Location
  suggestions instead of just their own zone (reported: a Wall Light item suggesting Chandelier bins).
  Category is now also shown on the Item Search card, and included in CSV export/import (template +
  instructions updated too).
- Backfilled Category on the 5 real items already in production (matched by SKU code, e.g. `-WALL-` →
  Wall Lights, `-CHANDL-` → Chandeliers, `-TABLE-` → Table Lamps) via the `/api/sync` endpoint directly.
- **Web app bin entries are read-only by default**, with an Edit/Done toggle button per entry, so a
  stray click/scroll can't change an already-submitted Counter/Verifier count or Bin Location — the web
  app has no Counter/Verifier role lock the way the phone app does. A freshly added entry (via "+ Add new
  entry") starts unlocked, since it's obviously meant to be typed into right away.
- **Add Item's Item Name is now optional** (SKU still required) — "+ Add Item" is also used to log an
  item not yet in the Zoho catalog, sometimes before its name is known. Added a free-text **Notes** field
  on items, shown on the Item Search card.
- **Role-exclusivity guardrail at phone login:** a name that has already submitted bin-count data as
  Counter can no longer log in as Verifier (and vice versa), so one person's identity can't swap roles
  mid-count. Checked via a direct API call at login time, before the local SQLite db loads.

## 2026-12-09: Railway deployment, Reserved/For Release tracking, and a bilingual User Guide

- **Deployed to Railway as three isolated services** inside the existing `inventory-subsystem` project
  (never touching its unrelated `inventory-api`/`Postgres`): `item-checker-api` (Node/Express + its own
  Postgres), `item-checker-web` (static site wrapper around `ItemChecker.html`), and the Android app
  rebuilt against the live API URL.
- **Reserved for SO / For Release ("+ Commitment") tracking**, per bin count entry, per the migration
  handoff's "count everything physically on the shelf, including reserved stock" rule:
  - New `commitment_type` (`none`/`reserved`/`for_release`), `commitment_qty`, `commitment_ref`,
    `commitment_notes` columns on `bin_counts`, synced like every other bin field.
  - A collapsible "+ Commitment" section on each bin entry (web + phone), auto-expanded once set.
  - **For Release** quantities are subtracted out of the Zoho Opening Balance export (dropped entirely
    if fully held back); **Reserved for SO** quantities export unchanged. Neither affects the
    MATCH/MISMATCH/physical_stock logic.
  - Two new report presets, "Reservations" and "For Release", and a "Reserve Qty / SO#" column on the
    web app's All Items per-bin breakdown table.
  - **Verifier-only editing on the phone** — the Commitment fields are disabled on a Counter-logged-in
    device, same as the Verifier count field already was.
- **Item visibility no longer locked to the phone's logged-in warehouse.** The warehouse chosen at phone
  login still tags the device and gates which fields it can edit, but no longer filters which items show
  up in Item Search or All Items — any item from any warehouse is now visible/searchable from any device.
- **Role-restricted sidebar link in the separate Inventory Subsystem dashboard:** the "Inventory Count"
  tool link, added under a new "Tools" section, is now gated behind `has('ADMIN')` alongside the Admin
  menu.
- **Renamed "Item Checker" to "Inventory Count"** in all user-facing text, and re-themed the web/phone UI
  (violet accent, Inter font) to match the Inventory Subsystem dashboard's own design system via a single
  Tailwind config remap.
- **Web app header rearranged:** Item Search/All Items tabs moved into their own row below the header;
  Import, Export, +Add Item, User Guide, Download APK, and Sign out moved to the header's top-right.
  Phone header: Sign out pinned top-right next to the title; the role/name/warehouse pill moved to its
  own row below.
- **Selected-row highlight** on the All Items table (violet background + ring) so it's obvious which row
  is expanded.
- **"Download APK" and "User Guide" buttons** in both apps' header — the web app now bundles and serves
  the latest built Android APK and a bilingual (English + Tagalog) user manual with real screenshots of
  both apps (`manual/manual.html`), regenerated into `web/public/` by `web/sync.mjs` on every deploy.

## 2026-12-08: Multiple bins per item, role-based phone login, and Zoho Opening Balance export

- **An item can now be counted across several bins.** Instead of one Counter/Verifier count per
  item, add as many **bin count entries** as needed (Desktop & web/phone), each with its own bin
  location and its own Counter and Verifier count. Opening Stock Qty is no longer typed in by
  hand — it's the sum of every bin's Verifier count, recalculated automatically the moment a count
  is submitted.
  - Each bin entry shows **MATCH** or **MISMATCH** on its own (Counter vs. Verifier for that bin);
    the item overall is **TO COUNT** until every added bin has both counts in, then **MATCH** or
    **MISMATCH** against the total.
  - "Verifier 1"/"Verifier 2" are renamed **Counter** and **Verifier** — the Verifier's count is
    always the final, authoritative number for that bin.
  - Add, edit, and delete bin entries from the same Item Search card on both the web app and the
    phone app — no separate screen.
- **Role-based phone login:** signing in on the phone app now also asks for a **role** (Counter or
  Verifier) and a **warehouse**, set once per device. A Counter device can only type into the
  Counter field; only a Verifier device can tap Submit. The item lists and search are locked to
  that device's chosen warehouse for the rest of the session.
- **Zoho Opening Balance export:** a new "Zoho Opening Balance (.csv)" option in the Export menu
  builds a CSV in Zoho Inventory's own bulk-import format for Opening Stock — one row per submitted
  bin, matched by SKU, with Opening Stock repeated across an item's bins and each row's own Bin
  Quantity. A preview table shows the exact rows before downloading.
- **Android:** cleartext (plain HTTP) traffic is now allowed in the app manifest, needed to reach a
  local test server during development.

## 2026-10-06: Phone resolution adaptation & Item Search workflow (Desktop & APK)

- **Phone resolution responsiveness:**
  - Added `viewport-fit=cover` and safe-area inset padding for modern mobile phone screens.
  - Header navigation adapts responsively: on phone resolutions (360px–412px), the tabs become a full-width, touch-friendly segmented control right beneath the header bar for easy thumb switching between `Item Search` and `All Items`.
  - Item Search card scales dynamically across narrow screen widths without clipping or horizontal overflow.
  - **Auto-adjusting Search & Clear buttons:** In `Item Search`, the `[ Search ]` and `[ Clear ]` buttons automatically adapt and wrap on narrow/phone window widths, remaining centered and accessible without getting clipped.
  - Verifier count inputs support `inputmode="numeric"` to summon the phone's numeric keypad directly.
  - Stat cards in `All Items` cleanly form a 2x2 grid on mobile phones (Total Items, Active, To count, Mismatch).
- **Removed Physical Stock from Item Card:** Physical Stock is no longer visible on the item verification card/modal in both the desktop Tkinter app (`ItemChecker.pyw`) and mobile/APK app (`ItemChecker.html`), maintaining blind counting verification integrity.
- **Auto edit mode for empty counts:** When opening an item card, any verifier without a saved count (`None`/empty) opens directly in an entry field (`Edit mode`) with an inline Save button.
- **Locked counts with inline edit:** When a verifier has a saved count, it displays as a formatted number (highlighted in red if differing from physical stock) with an `Edit` button to unlock and modify it.
- **Fast keyboard workflow:** Pressing `<Enter>` in Verifier 1 saves the value and immediately moves focus to Verifier 2 if it is also in edit mode.
- **Instant result calculation:** Saving counts immediately recalculates and displays status (`MATCH`, `MISMATCH`, `TO COUNT`) in real time.
- **New "Item Search" tab & embedded card view:** Added a dedicated "Item Search" tab featuring a fast scan/search bar at the top. Searching by SKU (or scanning a barcode) immediately renders the item card directly inside the tab with direct count inputs and no Close button.
- **Renamed "Items" to "All Items":** The full imported item list, table view, stat summary counters, and filters are now located in the "All Items" tab.
- **Hidden SQL Console tab:** The SQL Console tab is hidden from the main tab interface.
- **Removed bottom Edit button:** Removed the bottom `Edit` button from the item card/modal. Each verifier has its own inline `Edit`/`Save` controls directly in its tile, keeping the bottom clean with only `Delete` (no Close button in embedded search card).
- **Android APK rebuilt:** `ItemChecker.apk` recompiled and synced with updated web assets.

## 2026-09-30: Stock count with two verifiers

- **Committed Stock and Available are removed** from the form, item card, stat cards, import and export. Older databases keep the column, unused.
- **New field: Bin Location** (optional), with suggestions from bins already used. Search matches it. A Zoho export's `CF.Loc` column is imported as Bin Location (`Bin Name` is used only when there is no CF.Loc).
- **Add Item:** Item Name and SKU are still required.
- **Edit Item:** Item Name and SKU are read-only.
  - Physical Stock 0: Physical Stock can be edited.
  - Physical Stock more than 0: Physical Stock is read-only, and **Verifier 1 (Count)** and **Verifier 2 (Count)** appear.
- New status rules: **MATCH** (both counts equal Physical Stock), **MISMATCH**, **TO COUNT** (a count is missing), **NO STOCK**. The item card shows the count result; a count that differs is red.
- Stat cards: **To count** and **Mismatch** replace Committed QTY and Over-committed; tap them to filter the list.
- Export adds Bin Location, Verifier 1 Count, Verifier 2 Count and a read-only Count Result column. Import reads them; a file without those columns keeps the saved values.

## 2026-09-30: Android app

- New `android-app/` folder: Item Checker as an Android app, built from the same screens as `ItemChecker.html`.
- Works without internet; its libraries are saved inside the app. The list is saved on the phone.
- Import shows every file so `items.db` can be picked; Export opens the phone's Share menu.
- Install file: `ItemChecker.apk`. How to install and rebuild is in the README.

## 2026-09-30: Warehouse field and Zoho Inventory import

- New optional **Warehouse** field in both apps, Supabase and the SQLite schema. It shows on the item card and in the Add/Edit form (with suggestions from warehouses already used), and search matches it. The list still shows only Item Name, SKU and ItemRef.
- Included in Excel/CSV import and export and the import template. Importing a file without a Warehouse column keeps the warehouses already saved.
- Import reads a Zoho Inventory item export directly: `Warehouse Name` → Warehouse, `CF.ITEMREF` → ItemRef, `Stock On Hand` → Physical Stock, `Status` (Active/Inactive) → Active.
- Supabase needs the column `warehouse` (exact name). `supabase_setup.sql` adds it.

**Shared online list turned off**
- Supabase is no longer used. The desktop app works on `items.db` again, and the web page saves in the browser.
- The shared-list code is still there and comes back when the Supabase URL and key are filled in again.

## 2026-09-29: ItemRef field and a simpler, responsive item view

**New field: ItemRef**
- Optional text field on every item, in the web page, the desktop app, Supabase and the SQLite schema.
- Included in search, sorting, the Add/Edit form, Excel/CSV import and export, and the import template.
- Importing a file without an ItemRef column keeps the ItemRefs already saved.
- Older databases (`items.db`, browser storage, `.db` backups) get the column automatically when opened.
- Supabase needs the column `item_ref` (exact name). `supabase_setup.sql` adds it.

**Item list shows only Item Name, SKU and ItemRef**
- Opening an item shows a card with Item Name, SKU, ItemRef, Physical Stock, Committed Stock, Available and Active, plus Edit, Mark active/inactive and Delete.
- Web: tap or click the item. Desktop: double-click, or select it and press Enter or View.
- The desktop table no longer colors rows by status. Inactive items are still greyed out, and the status filter still works.

**Works on phones and small windows**
- Web: a phone gets a tappable list, a round + button to add items, a card that slides up from the bottom, and inputs that do not zoom the page.
- Desktop: the columns stretch with the window; the stat cards, header buttons, filters and action buttons wrap on a narrow window (down to 380 px wide).

## 2026-09-25: Shared online list

- Both apps share one item list through Supabase, with email/password sign-in.
- The web version is published on GitHub Pages: https://yhelie08.github.io/Item-List/
- The desktop app keeps its online copy in `items_online_cache.db` and never overwrites `items.db`.

## 2026-09-25: First version

- Desktop app (Python + Tkinter) and web version, both on SQLite.
- Status rules: OVER-COMMITTED, NO STOCK, LOW, OK.
- Import and export as Excel, CSV and SQLite backup; SQL console.
