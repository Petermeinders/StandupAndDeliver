// Spellbound cloud saves over real HTTP: PIN issue, download, replace, conflict, limits.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GAME_MODULES } from '../src/games/registry.js';
import { createApp } from '../src/http.js';
import { RoomManager } from '../src/rooms.js';
import { normalizePin, PIN_ALPHABET, PIN_LENGTH } from '../src/saves.js';

let http: Server;
let url: string;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'sb-saves-'));
  const noop = () => {};
  const rooms = new RoomManager({ toRoom: noop, toSocket: noop, join: noop, leave: noop }, GAME_MODULES,
    { graceMs: 30_000, emptyRoomMs: 300_000, idleRoomMs: 7_200_000, lobbyReturnMs: 300 });
  http = createServer(createApp(rooms, '/nonexistent', { saveDir: dir, saveLimits: { maxMissesPerHour: 5, maxUploadsPerHour: 100 } }));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/spellbound/saves`;
});

afterAll(() => { http.close(); rmSync(dir, { recursive: true, force: true }); });

const post = (body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const save = (gold: number) => ({ game: 'boneyard', version: 1, data: { gold, filler: 'x'.repeat(40_000) } });

describe('spellbound cloud saves', () => {
  it('normalizes PINs typed with dashes, spaces and lower case', () => {
    expect(normalizePin('abcd-efgh')).toBe('ABCDEFGH');
    expect(normalizePin('ABCD EFG')).toBeNull();
    expect(normalizePin('ABCD0EFG')).toBeNull();   // 0 is not in the alphabet
  });

  it('issues a PIN, serves the save back, and replaces it from the same base', async () => {
    const up = await post({ save: save(10) });
    expect(up.status).toBe(200);
    const { pin, updatedAt } = await up.json();
    expect(pin).toHaveLength(PIN_LENGTH);
    expect([...pin].every((c: string) => PIN_ALPHABET.includes(c))).toBe(true);

    const got = await (await fetch(`${url}/${pin.slice(0, 4).toLowerCase()}-${pin.slice(4)}`)).json();
    expect(got.save.data.gold).toBe(10);
    expect(got.updatedAt).toBe(updatedAt);

    await new Promise((r) => setTimeout(r, 5));
    const again = await post({ save: save(20), pin, baseUpdatedAt: updatedAt });
    expect(again.status).toBe(200);
    const next = await again.json();
    expect(next.pin).toBe(pin);
    expect(next.updatedAt).toBeGreaterThan(updatedAt);
    expect((await (await fetch(`${url}/${pin}`)).json()).save.data.gold).toBe(20);
  });

  it('answers 409 with the cloud copy when another device uploaded since, unless forced', async () => {
    const { pin, updatedAt } = await (await post({ save: save(1) })).json();
    await new Promise((r) => setTimeout(r, 5));
    const other = await (await post({ save: save(2), pin, baseUpdatedAt: updatedAt })).json();
    const stale = await post({ save: save(3), pin, baseUpdatedAt: updatedAt });
    expect(stale.status).toBe(409);
    const conflict = await stale.json();
    expect(conflict.save.data.gold).toBe(2);
    expect(conflict.updatedAt).toBe(other.updatedAt);
    const forced = await post({ save: save(3), pin, baseUpdatedAt: updatedAt, force: true });
    expect(forced.status).toBe(200);
    expect((await (await fetch(`${url}/${pin}`)).json()).save.data.gold).toBe(3);
  });

  it('rejects bad bodies and uploads to PINs that do not exist', async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ save: [1, 2] })).status).toBe(400);
    expect((await post({ save: save(1), pin: 'ZZZZZZZZ' })).status).toBe(404);
  });

  it('accepts saves far above the 16 kB default body limit', async () => {
    const big = { game: 'boneyard', data: { blob: 'y'.repeat(900_000) } };
    expect((await post({ save: big })).status).toBe(200);
  });

  it('locks an IP out after too many wrong PINs', async () => {
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await fetch(`${url}/QQQQQQQQ`)).status;
    expect(last).toBe(429);
  });
});
