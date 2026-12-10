// Spellbound cloud saves: a save file kept under a server-issued PIN, no accounts.
// The PIN is the only credential, so it is long enough (8 characters from a 31-letter alphabet, ~40 bits) that
// guessing is hopeless behind the per-IP limits below. Saves are opaque JSON blobs stored one file per PIN.
import express, { type Router } from 'express';
import { randomInt } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** No 0/O, 1/I/L: a PIN gets read aloud and typed on a phone. */
export const PIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PIN_LENGTH = 8;
export const MAX_SAVE_BYTES = 2 * 1024 * 1024;
const PIN_RE = new RegExp(`^[${PIN_ALPHABET}]{${PIN_LENGTH}}$`);

export interface StoredSave { pin: string; updatedAt: number; save: unknown }

/** Upper-case, drop spaces and dashes. Returns null when it can't be a PIN. */
export function normalizePin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const pin = raw.toUpperCase().replace(/[\s-]+/g, '');
  return PIN_RE.test(pin) ? pin : null;
}

export function newPin(): string {
  let pin = '';
  for (let i = 0; i < PIN_LENGTH; i++) pin += PIN_ALPHABET[randomInt(PIN_ALPHABET.length)];
  return pin;
}

/** One JSON file per PIN under `dir`. Writes go to a temp file first so a crash never leaves half a save. */
export function createSaveStore(dir: string) {
  const file = (pin: string) => path.join(dir, `${pin}.json`);
  return {
    async get(pin: string): Promise<StoredSave | null> {
      try { return JSON.parse(await readFile(file(pin), 'utf8')) as StoredSave; } catch { return null; }
    },
    async put(rec: StoredSave): Promise<void> {
      await mkdir(dir, { recursive: true });
      const tmp = `${file(rec.pin)}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(rec));
      await rename(tmp, file(rec.pin));
    },
  };
}
export type SaveStore = ReturnType<typeof createSaveStore>;

/** Sliding one-hour window per key. */
function limiter(max: number, windowMs = 60 * 60_000) {
  const hits = new Map<string, number[]>();
  return {
    blocked(key: string): boolean {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      hits.set(key, recent);
      return recent.length >= max;
    },
    hit(key: string): void { const list = hits.get(key) ?? []; list.push(Date.now()); hits.set(key, list); },
  };
}

export interface SaveRouteOptions { maxMissesPerHour?: number; maxUploadsPerHour?: number }

/**
 * GET  /api/spellbound/saves/:pin       → { pin, updatedAt, save } or 404
 * POST /api/spellbound/saves            { save, pin?, baseUpdatedAt?, force? } → { pin, updatedAt }
 *   No pin: a new PIN is issued. With a pin: the save there is replaced, unless the cloud copy changed since
 *   `baseUpdatedAt` (another device uploaded), which answers 409 with the cloud copy so the player can choose.
 *   `force` skips that check (the player chose to keep this device's save).
 */
export function saveRoutes(store: SaveStore, opts: SaveRouteOptions = {}): Router {
  const misses = limiter(opts.maxMissesPerHour ?? 30);
  const uploads = limiter(opts.maxUploadsPerHour ?? 60);
  const r = express.Router();
  r.use(express.json({ limit: MAX_SAVE_BYTES }));

  r.get('/:pin', async (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (misses.blocked(ip)) { res.status(429).json({ error: 'Too many wrong PINs. Try again in an hour.' }); return; }
    const pin = normalizePin(req.params.pin);
    const rec = pin ? await store.get(pin) : null;
    if (!rec) { misses.hit(ip); res.status(404).json({ error: 'No save found for that PIN.' }); return; }
    res.json(rec);
  });

  r.post('/', async (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (uploads.blocked(ip)) { res.status(429).json({ error: 'Too many uploads. Try again in an hour.' }); return; }
    const { save, force } = req.body ?? {};
    if (!save || typeof save !== 'object' || Array.isArray(save)) { res.status(400).json({ error: 'Missing save data.' }); return; }
    uploads.hit(ip);
    let pin: string | null = null;
    if (req.body.pin != null) {
      if (misses.blocked(ip)) { res.status(429).json({ error: 'Too many wrong PINs. Try again in an hour.' }); return; }
      pin = normalizePin(req.body.pin);
      const existing = pin ? await store.get(pin) : null;
      // Uploading to a PIN that doesn't exist would let anyone mint chosen PINs; count it as a miss.
      if (!existing || !pin) { misses.hit(ip); res.status(404).json({ error: 'No save found for that PIN.' }); return; }
      const base = Number(req.body.baseUpdatedAt);
      if (!force && existing.updatedAt !== base) { res.status(409).json({ error: 'The cloud save changed on another device.', ...existing }); return; }
    } else {
      do pin = newPin(); while (await store.get(pin));
    }
    const rec: StoredSave = { pin, updatedAt: Date.now(), save };
    await store.put(rec);
    res.json({ pin: rec.pin, updatedAt: rec.updatedAt });
  });

  return r;
}
