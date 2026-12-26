// Copies the root ItemChecker.html into web/public/index.html so this service can deploy it as a
// static site — mirrors android-app/build-www.mjs, which does the same thing for the Android build.
// Also copies the latest built Android debug APK alongside it, so the web app's "Download APK"
// button always serves whatever was last built with `gradlew assembleDebug`.
// Runs automatically as part of `npm start` (see package.json) on every deploy, so a plain GitHub
// push is enough — only run it by hand (`npm run sync`) if you want web/public/ refreshed locally
// without starting the server.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const destDir = join(here, 'public');
mkdirSync(destDir, { recursive: true });

const src = join(here, '..', 'ItemChecker.html');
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
const manualSrc = join(here, '..', 'manual', 'manual.html');
const manualDest = join(destDir, 'manual.html');
copyFileSync(manualSrc, manualDest);
console.log(`Copied ${manualSrc} -> ${manualDest}`);

const manualImagesSrc = join(here, '..', 'manual', 'images');
const manualImagesDest = join(destDir, 'images');
mkdirSync(manualImagesDest, { recursive: true });
for (const f of readdirSync(manualImagesSrc)) {
  copyFileSync(join(manualImagesSrc, f), join(manualImagesDest, f));
}
console.log(`Copied ${manualImagesSrc} -> ${manualImagesDest}`);
