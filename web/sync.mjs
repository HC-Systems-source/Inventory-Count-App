// Copies ItemChecker.html into web/public/index.html so this service can deploy it as a static
// site — mirrors android-app/build-www.mjs, which does the same thing for the Android build. Also
// copies the latest built Android debug APK alongside it, so the web app's "Download APK" button
// always serves whatever was last built with `gradlew assembleDebug`.
// Runs automatically as part of `npm start` (see package.json) on every deploy, so a plain GitHub
// push is enough — only run it by hand (`npm run sync`) if you want web/public/ refreshed locally
// without starting the server.
//
// item-checker-web deploys with Root Directory "web", so a GitHub-based build only ever has this
// folder's own files to work with — it can't reach ../ItemChecker.html or ../manual the way a full
// repo checkout can. ItemChecker.html and manual/ are therefore kept as committed copies inside
// web/ itself (synced in from the repo root whenever they change); firstExisting() below prefers
// those, falling back to the sibling path for a full local checkout where only the root copy may
// have been edited.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const destDir = join(here, 'public');
mkdirSync(destDir, { recursive: true });

function firstExisting(...paths) {
  return paths.find((p) => existsSync(p));
}

const src = firstExisting(join(here, 'ItemChecker.html'), join(here, '..', 'ItemChecker.html'));
const dest = join(destDir, 'index.html');
copyFileSync(src, dest);
console.log(`Copied ${src} -> ${dest}`);

const apkSrc = join(here, '..', 'android-app', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const apkDest = join(destDir, 'InventoryCount.apk');
if (existsSync(apkSrc)) {
  copyFileSync(apkSrc, apkDest);
  console.log(`Copied ${apkSrc} -> ${apkDest}`);
} else {
  console.warn(`No APK found at ${apkSrc} — skipping (build it with android-app's gradlew assembleDebug first).`);
}

// User guide (bilingual manual with screenshots) — served at /manual.html so the "User Guide"
// header button can link straight to it on both the web app and the mobile app's system browser.
const manualDir = firstExisting(join(here, 'manual'), join(here, '..', 'manual'));
const manualSrc = join(manualDir, 'manual.html');
const manualDest = join(destDir, 'manual.html');
copyFileSync(manualSrc, manualDest);
console.log(`Copied ${manualSrc} -> ${manualDest}`);

const manualImagesSrc = join(manualDir, 'images');
const manualImagesDest = join(destDir, 'images');
mkdirSync(manualImagesDest, { recursive: true });
for (const f of readdirSync(manualImagesSrc)) {
  copyFileSync(join(manualImagesSrc, f), join(manualImagesDest, f));
}
console.log(`Copied ${manualImagesSrc} -> ${manualImagesDest}`);
