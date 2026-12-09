# Inventory Count

A stock-count tool for the HomeCartel Zoho migration physical count. One Item Name/SKU/ItemRef/Warehouse/Bin
catalog, counted bin-by-bin by a **Counter** and a **Verifier**, synced live between a web app and an
Android app through a small Railway-hosted server. Also known as "Item Checker" in older history entries
below and in some file/service names (`ItemChecker.html`, `item-checker-api`, `item-checker-web`).

## Apps

- **Web app** (`ItemChecker.html`, deployed as `web/`) — for admins/reviewers, any browser, no install.
  Live at the `item-checker-web` Railway service.
- **Mobile app** (`android-app/`, same `ItemChecker.html` screens via Capacitor) — for people physically
  counting stock. Each phone logs in once as either **Counter** or **Verifier**, with a name and a
  warehouse, and stays logged in until Sign out.
- **Server** (`server/`) — a small Node/Express API in front of its own Postgres database (`BC_FIELDS`/
  `FIELDS` arrays drive sync), deployed as the `item-checker-api` Railway service. Both apps also run
  entirely offline on a local SQLite copy (via sql.js) and sync to the server in the background every
  few seconds whenever online — not a hard dependency for using either app.
- **User Guide** (`manual/manual.html`) — a bilingual (English + Tagalog) walkthrough with real
  screenshots of both apps, linked from the "User Guide" button in both apps' header toolbar.

All three (`item-checker-api`, its own Postgres, and `item-checker-web`) are separate Railway services
inside the `inventory-subsystem` project, fully isolated from that project's unrelated `inventory-api` /
`Postgres` services.

A legacy **desktop app** (`ItemChecker.pyw`, Python + Tkinter) also exists from before the bin/role/sync
rework described below — see the "Legacy desktop app" section at the bottom for what still applies to it.

## How counting works

- An item can have **several bin count entries** — one per bin it was actually found in. Each entry has
  its own Bin Location, **Counter** count, and **Verifier** count.
- **Opening Stock Qty** is never typed in directly. It's the sum of every *submitted* bin's Verifier
  count, recalculated automatically (server-side trigger) the moment a bin entry is submitted.
- Per-bin status: **TO COUNT** (Counter or Verifier count still missing) → **MATCH** (they agree) or
  **MISMATCH** (they don't). The item-level status rolls this up across all its bins.
- On the phone, a device logged in as **Counter** can only type into the Counter field; a device logged
  in as **Verifier** can only type into the Verifier field, the "+ Commitment" section (see below), and
  is the only one who can tap **Submit** once both counts are in. The web app has no role lock — any
  field is editable there, for review/correction.
- Item visibility and search are **not** restricted by the warehouse chosen at phone login — that
  warehouse only tags who's counting and gates which fields that device can edit; any item from any
  warehouse shows up and is searchable from any device.

## Reserved / For Release (Commitment tracking)

Built for the migration's "count everything physically on the shelf, including stock already committed
to an open Sales Order" rule (see `Inventory-Count-Tool-Handoff.md` section 3). Each bin count entry has
an optional **"+ Commitment"** section (editable on both apps, Verifier-only on the phone):

- **Reserved for SO** — still counted as Opening Stock; the SO gets re-raised in the new org.
- **For Release** (paid, awaiting pickup) — held back out of the Zoho Opening Balance export so it isn't
  double-counted, since there's no SO left to re-raise for it.

Each has a Reserved qty, an SO# / Reference, and free-text Notes. The web app's All Items table shows
this per bin in its own "Reserve Qty / SO#" column, and two report presets ("Reservations", "For
Release") list it out for reconciliation.

## Item fields

Item Name, SKU, ItemRef (optional), Warehouse (optional), Bin Location (per bin count entry), Opening
Stock Qty (computed), Active, and `source` (`import` vs `manual`, drives the "Manual Items" stat tile).
SKUs are unique and not case-sensitive.

**Add Item:** Item Name and SKU are required; the rest is optional.

## Using the web app

- **Item Search** tab: scan or search by SKU, name, ItemRef, warehouse, or bin. Shows the item card with
  every Bin Counts entry inline, each with its own Counter/Verifier fields and "+ Commitment".
- **All Items** tab: stat tiles (Bins to Count, Items to Count, Mismatch, Manual Items), search + status
  filters, and a sortable table. Clicking a row expands it in place (highlighted) to a full per-bin
  breakdown: Bin Location, Quantity, Warehouse, Status, Submitted Status, Reserve Qty/SO#, Counter,
  Verifier.
- **Import** a .csv/.xlsx catalog (Item Name, SKU, ItemRef, Warehouse, Bin Location, Active — an existing
  SKU updates, a new one is added), or restore a `.db` backup.
- **Export** to Excel/CSV, a SQLite `.db` backup, or the **Zoho Opening Balance (.csv)** — the file that
  actually gets uploaded to Zoho once counting is done, with "For Release" quantities already subtracted.
- **Download APK** and **User Guide** links in the header.

## Files

- `ItemChecker.html` — the shared app screens (web + phone), SQLite schema, sync logic, UI.
- `server/` — Node/Express API + Postgres schema (`schema.sql`), deployed as `item-checker-api`.
- `web/` — static-site wrapper around `ItemChecker.html` (`sync.mjs` regenerates `web/public/` from the
  root `ItemChecker.html`, the latest built Android APK, and `manual/`), deployed as `item-checker-web`.
- `android-app/` — the Android app (Capacitor), same screens as `ItemChecker.html`.
- `manual/` — the bilingual user guide (`manual.html` + `images/`), bundled into `web/public/` on deploy.
- `Inventory-Count-Tool-Handoff.md` — the migration project's original requirements handoff; the basis
  for the Reserved/For Release feature and the physical-count rules this tool enforces.
- `HISTORY.md` — list of changes, newest first.
- `ItemChecker.pyw`, `schema.sql`, `supabase_setup.sql`, `index.html` — legacy desktop app (see below).

## Deploying

```bash
# Server (after editing server/schema.sql or server/index.js)
cd server && railway up --service item-checker-api --ci --json

# Web app (after editing ItemChecker.html, rebuilding the APK, or editing manual/)
cd web && node sync.mjs && railway up --service item-checker-web --ci --no-gitignore --json

# Android app (after editing ItemChecker.html)
cd android-app && npm run sync && cd android && ./gradlew.bat assembleDebug
# APK: android-app/android/app/build/outputs/apk/debug/app-debug.apk
# adb install -r app/build/outputs/apk/debug/app-debug.apk
```

`web/sync.mjs` also copies the latest built APK and the `manual/` folder into `web/public/` on every run,
so run the Android build *before* the web sync+deploy if you want the web app's Download APK / User Guide
links to serve the newest copies.

## Where the data is saved

Both apps keep a full local SQLite copy (via sql.js) and sync it to the shared Postgres server in the
background. Each device/browser can work fully offline; changes merge in once back online. The server is
the single source of truth across devices.

---

## Legacy desktop app

`ItemChecker.pyw` (Python 3.11+, Tkinter) predates the bin-count/role/Railway-sync rework above and still
works standalone against its own local `items.db` — it was not part of today's reworked counting/sync
flow and is kept only for reference.

```
pip install openpyxl   # optional, for Excel import/export
pythonw ItemChecker.pyw
```

Creates `items.db` next to the script (override with `ITEMCHECKER_DB`). The shared online list
(Supabase) it once used was turned off on 2026-09-30; `supabase_setup.sql` and the `SUPABASE_URL`/
`SUPABASE_ANON_KEY` wiring are still in the code if it's ever needed again.
