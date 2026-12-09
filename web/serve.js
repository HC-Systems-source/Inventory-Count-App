import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const PORT = process.env.PORT || 3000;
const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, 'public');

const app = express();
app.get('/health', (req, res) => res.json({ ok: true }));
app.use(express.static(publicDir));

app.listen(PORT, () => console.log(`Web app listening on ${PORT}`));
