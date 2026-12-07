import type { SpellboundSeat, SpellboundState } from '@arcade/shared';
import type { GameContext, GameInstance, GameModule, Player } from './types.js';
import { fail, ok } from './types.js';

const cleanId = (v: unknown, fallback: string, max = 32): string => {
  if (typeof v !== 'string') return fallback;
  const s = v.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, max);
  return s || fallback;
};

const cleanStringList = (v: unknown, maxLen = 16): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v.slice(0, maxLen)) {
    const clean = cleanId(item, '', 36);
    if (clean) out.push(clean);
  }
  return out;
};

const cleanRings = (v: unknown, maxLen = 6): unknown[] =>
  Array.isArray(v) ? v.slice(0, maxLen).filter((r) => r && typeof r === 'object') : [];

/**
 * Lightweight host-authoritative session manager for Spellbound Academy Survival.
 * Keeps lobby loadouts, run seed/settings, and disconnect state on the Arcade server;
 * real-time combat snapshots & inputs flow through `relay:send` / `relay:msg`.
 */
function createSpellbound(ctx: GameContext, settings: Record<string, unknown>): GameInstance {
  const { room } = ctx;
  const seed = Number.isSafeInteger(settings.seed) ? (Number(settings.seed) >>> 0) : Math.floor(ctx.rng() * 0xffffffff);
  const yard = cleanId(settings.yard, 'old');
  const difficulty = cleanId(settings.difficulty, 'normal');
  let wave = Math.max(1, Math.min(999, Math.floor(Number(settings.wave) || 1)));
  let phase: SpellboundState['phase'] = 'Playing';
  let result: SpellboundState['result'] = null;

  const loadouts = new Map<string, {
    wizardId: string;
    starterId: string | null;
    secondary: string | null;
    perks: string[];
    rings: unknown[];
    tracks: string[];
    ready: boolean;
  }>();
  const rawLoadouts = (settings.loadouts && typeof settings.loadouts === 'object' ? settings.loadouts : {}) as Record<string, Record<string, unknown>>;

  const ensureSeat = (p: Player) => {
    let l = loadouts.get(p.id);
    if (!l) {
      const init = rawLoadouts[p.id]
        ?? rawLoadouts[p.name]
        ?? (p.joinLoadout && typeof p.joinLoadout === 'object' ? p.joinLoadout : null)
        ?? {};
      l = {
        wizardId: cleanId(init.wizardId, 'vesper'),
        starterId: typeof init.starterId === 'string' ? cleanId(init.starterId, '') || null : null,
        secondary: typeof init.secondary === 'string' ? cleanId(init.secondary, '') || null : null,
        perks: cleanStringList(init.perks),
        rings: cleanRings(init.rings),
        tracks: cleanStringList(init.tracks, 24),
        ready: true,
      };
      loadouts.set(p.id, l);
    }
    return l;
  };

  for (const p of room.players) if (!p.isBot) ensureSeat(p);

  function view(): SpellboundState {
    const humans = room.players.filter((p) => !p.isBot);
    const host = humans.find((p) => p.isHost) ?? humans[0];
    const seats: SpellboundSeat[] = humans.map((p, idx) => {
      const l = ensureSeat(p);
      return {
        id: p.id,
        name: p.name,
        seatIndex: idx,
        isHost: p.isHost,
        isConnected: p.isConnected,
        wizardId: l.wizardId,
        starterId: l.starterId,
        secondary: l.secondary,
        perks: l.perks,
        rings: l.rings,
        tracks: l.tracks,
        ready: l.ready,
      };
    });
    return {
      phase,
      mode: 'wave',
      seed,
      yard,
      difficulty,
      wave,
      hostId: host?.id ?? '',
      seats,
      result,
    };
  }

  function broadcast(): void {
    const state = view();
    for (const p of room.players) ctx.sendState(p, state);
  }

  return {
    start() {
      phase = 'Playing';
      broadcast();
    },
    sync() {
      broadcast();
    },
    action(player, action, payload) {
      const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      if (action === 'SetLoadout') {
        const l = ensureSeat(player);
        if (typeof body.wizardId === 'string') l.wizardId = cleanId(body.wizardId, l.wizardId);
        if ('starterId' in body) l.starterId = typeof body.starterId === 'string' ? cleanId(body.starterId, '') || null : null;
        if ('secondary' in body) l.secondary = typeof body.secondary === 'string' ? cleanId(body.secondary, '') || null : null;
        if ('perks' in body) l.perks = cleanStringList(body.perks);
        if ('rings' in body) l.rings = cleanRings(body.rings);
        if ('tracks' in body) l.tracks = cleanStringList(body.tracks, 24);
        if (typeof body.ready === 'boolean') l.ready = body.ready;
        broadcast();
        return ok();
      }
      if (action === 'SetWave') {
        if (!player.isHost) return fail('Only the host can update wave progress.');
        wave = Math.max(1, Math.min(999, Math.floor(Number(body.wave) || wave)));
        broadcast();
        return ok();
      }
      if (action === 'EndRun') {
        if (!player.isHost) return fail('Only the host can finish the run.');
        phase = 'GameOver';
        result = {
          won: !!body.won,
          wave: Math.max(0, Number(body.wave) || 0),
          kills: Math.max(0, Number(body.kills) || 0),
          level: Math.max(1, Number(body.level) || 1),
          gold: Math.max(0, Number(body.gold) || 0),
        };
        broadcast();
        ctx.endGame();
        return ok();
      }
      return fail(`Unknown Spellbound action: ${action}`);
    },
    onDisconnected() {
      broadcast();
    },
    onJoined(player) {
      ensureSeat(player);
      broadcast();
    },
    onDropped(name) {
      for (const p of room.players) {
        if (p.name === name) loadouts.delete(p.id);
      }
      broadcast();
    },
    onGraceExpired(name) {
      const idx = room.players.findIndex((p) => p.name === name && !p.isConnected);
      if (idx >= 0) {
        loadouts.delete(room.players[idx].id);
        room.players.splice(idx, 1);
        ctx.broadcastRoom();
      }
      broadcast();
    },
    onLeft(name) {
      for (const p of room.players) {
        if (p.name === name) loadouts.delete(p.id);
      }
      const state = view();
      state.seats = state.seats.filter((s) => s.name !== name);
      for (const p of room.players) {
        if (p.name !== name) ctx.sendState(p, state);
      }
    },
  };
}

export const spellbound: GameModule = {
  id: 'spellbound',
  minPlayers: 1,
  maxPlayers: 4,
  midRunJoin: true,
  create: createSpellbound,
};
