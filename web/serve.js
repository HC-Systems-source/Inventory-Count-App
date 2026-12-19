import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import express from 'express';

const PORT = process.env.PORT || 3000;
const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, 'public');
const indexPath = join(publicDir, 'index.html');
const indexRaw = readFileSync(indexPath);
const indexGz = gzipSync(indexRaw, { level: 6 });

const app = express();
app.get('/health', (req, res) => res.json({ ok: true }));

// Serve index.html with gzip (~50 KB vs 240 KB) and no-cache so standalone & iframe clients
// pick up deploys immediately without hard-refreshing.
app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  if (/\bgzip\b/i.test(req.get('accept-encoding') || '')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(indexGz);
  }
  return res.send(indexRaw);
});

// Explicit APK headers so mobile browsers & iframes download cleanly instead of opening garbage.
app.get('/InventoryCount.apk', (req, res, next) => {
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="InventoryCount.apk"');
  res.setHeader('Cache-Control', 'no-cache');
  next();
});

app.use(express.static(publicDir));

app.listen(PORT, () => console.log(`Web app listening on ${PORT}`));
