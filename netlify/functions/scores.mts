import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";
import type { Config, Context } from "@netlify/functions";

/* One blob per player per major version.
 *
 * Only a player writes their own key, so there is no shared counter here and
 * no read-modify-write race between people. Reading the board is a list plus
 * a parallel get of each key, which is fine at the scale this is built for
 * and avoids keeping an aggregate blob that everyone would have to update.
 *
 * Scores are keyed under the game's MAJOR version, so a rebalance starts a
 * clean table instead of leaving old runs sitting on top of it forever. */

/* Blobs default to eventual consistency: a write is durable at once, but the
 * key listing can take up to a minute to catch up. That meant a player's own
 * POST read back a board that did not yet contain the run it had just
 * written, so the board came back empty straight after a run and only filled
 * in later. Strong consistency costs a slower read and is worth it for a
 * handful of rows fetched once per menu. */
const STORE = { name: "voidrunner-scores", consistency: "strong" as const };
const MAX_ROWS = 200;
const NAME_MAX = 14;

/* Two kinds of row. Void Runner's boards rank a run by wave, then score.
 * The endless game has neither - it ranks by kills, then by how long the run
 * lasted in whole seconds - and posts to a board of its own (major 50). A
 * row is one or the other, never both, and every comparison below asks which
 * it is, so this one function can serve either game without either
 * corrupting the other's table. */
type Row = {
  name: string;
  wave?: number;
  score?: number;
  kills?: number;
  time?: number;
  ship: string;
  at: number;
};
function timed(r: Row | null): boolean {
  return !!r && typeof r.kills === "number";
}

/* FAE is one player's own hull. It has to be listed here or the server
 * would quietly coerce her runs to BLUE on the board - the same kind of
 * client/server mismatch that rejected every insanity wave. */
const SHIPS = ["YELLOW", "BLUE", "RED", "GREEN", "ORANGE", "PURPLE", "FAE", "SABLE"];

/* Everything below comes off the public internet, so none of it is trusted. */
function cleanName(v: unknown): string {
  const s = String(v ?? "").toUpperCase().replace(/[^A-Z0-9 _.-]/g, "").trim();
  return s.slice(0, NAME_MAX) || "ANON";
}
function cleanInt(v: unknown, lo: number, hi: number): number | null {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) return null;
  return n;
}
function cleanId(v: unknown): string | null {
  const s = String(v ?? "");
  return /^[a-z0-9]{6,32}$/.test(s) ? s : null;
}
function cleanMajor(v: unknown): string {
  const s = String(v ?? "1").replace(/[^0-9]/g, "");
  return s.slice(0, 4) || "1";
}

/* A run only counts if it beats what that player already has: further wave
 * first, then higher score on the same wave - or, for a timed row, longer.
 * A timed row always replaces an untimed one under the same key. */
function better(next: Row, prev: Row | null): boolean {
  if (!prev) return true;
  if (timed(next)) {
    if (!timed(prev)) return true;
    const nk = next.kills as number, pk = prev.kills as number;
    return nk > pk || (nk === pk && (next.time ?? 0) > (prev.time ?? 0));
  }
  if (timed(prev)) return false;
  if (next.wave !== prev.wave) return (next.wave as number) > (prev.wave as number);
  return (next.score as number) > (prev.score as number);
}
function order(a: Row, b: Row): number {
  if (timed(a) || timed(b))
    return ((b.kills ?? -1) - (a.kills ?? -1)) || ((b.time ?? 0) - (a.time ?? 0)) ||
           (a.at - b.at);
  return ((b.wave as number) - (a.wave as number)) ||
         ((b.score as number) - (a.score as number)) || (a.at - b.at);
}

/* One-off removals, and the only way one exists: there is no delete route,
 * and a POST is accepted only if it BEATS the stored row, so a row that
 * should never have been written cannot be taken back from the client.
 *
 * Both rows are demo runs from the same device. The first got there because
 * the client used to remember a run before checking whether it was a test.
 * V2.34 fixed that, but only for NEW records: the poisoned one already in
 * that browser survived, carried the live era, and was pushed back onto the
 * board by lbReconcile the moment a real row existed for it to "correct" -
 * so deleting the first row simply brought the second. V2.38 stamps the
 * device record with the generation that wrote it and ignores anything
 * older, which is what actually stops this; the removal below is only the
 * cleanup, and it is pointless without that client fix.
 *
 * Wave 102 at 533,870 is 1,445 short of a FLAWLESS 102-wave run - nothing
 * leaked in 102 waves - while implying 4.2% leaked across waves 100-102
 * alone. Both cannot hold. Waves 1-99 were awarded by the jump, not played.
 *
 * Matched on what the board already shows in public, NOT on the player's id:
 * ids double as recovery codes and one must never sit in a public repo.
 * Idempotent - once a row is gone it matches nothing, forever - and it rides
 * along with the read that was happening anyway, so it costs no extra
 * fetches. Safe to delete this block once it has run. */
const PURGE = [
  { major: "4", name: "SOFIHATTA", wave: 79, score: 275937 },   /* already gone */
  { major: "4", name: "SOFIHATTA", wave: 102, score: 533870 },
];
function isPurged(major: string, row: Row) {
  return PURGE.some((p) => major === p.major && row.name === p.name &&
                           row.wave === p.wave && row.score === p.score);
}

/* A player id is also that player's recovery code, so it is never sent out.
 * A row carries the first 16 hex characters of the id's SHA-256 instead,
 * which is enough for a client to find its own row and useless for posting
 * as somebody else. */
function sha(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}
function rowTag(id: string): string {
  return sha(id).slice(0, 16);
}

/* One-off moves, the same idea as PURGE: matched on what the board shows in
 * public, and on the SHA-256 of the id the row belongs with - never the id
 * itself. A player who typed a wrong code set her best run under it, then
 * recovered her real code; the row stayed behind under the wrong one, where
 * nothing could reach it. The first time her real code talks to the board,
 * the row moves onto it. Idempotent: once moved it matches nothing. */
const CLAIM = [
  { major: "50", name: "SOFIHATTA", kills: 27579, time: 2005, at: 1796821281438,
    to: "a84cd848ece36ce62b04d94f8337c96d21b8e9eef41e17aae669f542b8161b5a" },
];
async function claimFor(id: string) {
  const d = sha(id);
  const mine = CLAIM.filter((c) => c.to === d);
  if (!mine.length) return;
  const store = getStore(STORE);
  for (const c of mine) {
    const prefix = `v${c.major}/`;
    const { blobs } = await store.list({ prefix });
    for (const b of blobs) {
      if (b.key === prefix + id) continue;
      const r = (await store.get(b.key, { type: "json" })) as Row | null;
      if (!r || r.name !== c.name || r.kills !== c.kills || r.time !== c.time || r.at !== c.at) continue;
      const have = (await store.get(prefix + id, { type: "json" })) as Row | null;
      if (better(r, have)) await store.setJSON(prefix + id, r);
      await store.delete(b.key);
    }
  }
}

/* Registered players: one small blob per id, written when a client loads or
 * changes its name. It is what lets a recovery code be checked before anyone
 * has finished a run with it. */
type Player = { name: string; ship: string; at: number };
const PLAYERS = "p/";

/* The old game's boards. A code from Void Runner is a real code here too -
 * players bring theirs across - so a check that finds nothing in this store
 * asks those boards before saying no. */
const OLD_BOARDS = [
  "https://knox-voidrunner.netlify.app/api/scores?v=4",
  "https://knox-voidrunner.netlify.app/api/scores?v=2",
];
async function oldGameRow(id: string): Promise<{ name: string; ship: string } | null> {
  for (const u of OLD_BOARDS) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
      const d = (await r.json()) as { rows?: Array<{ id?: string; name?: string; ship?: string }> };
      const hit = (d.rows || []).find((x) => x.id === id);
      if (hit) return { name: String(hit.name || ""), ship: String(hit.ship || "") };
    } catch {
      /* the old site being slow or down must not break a check here */
    }
  }
  return null;
}

/* Does this code belong to anyone? Registered here, a row on any board here,
 * or a row on the old game's boards. */
async function lookup(id: string): Promise<{ name: string; ship: string } | null> {
  const store = getStore(STORE);
  const p = (await store.get(PLAYERS + id, { type: "json" })) as Player | null;
  const { blobs } = await store.list({ prefix: "v" });
  let row: Row | null = null;
  for (const b of blobs) {
    if (!b.key.endsWith("/" + id)) continue;
    const r = (await store.get(b.key, { type: "json" })) as Row | null;
    if (r && (!row || r.at > row.at)) row = r;
  }
  if (p || row) {
    return { name: (p && p.name) || (row && row.name) || "", ship: (row && row.ship) || (p && p.ship) || "" };
  }
  return oldGameRow(id);
}

async function readBoard(major: string) {
  const store = getStore(STORE);
  const prefix = `v${major}/`;
  const { blobs } = await store.list({ prefix });
  const rows = await Promise.all(
    blobs.slice(0, MAX_ROWS).map(async (b) => {
      const row = (await store.get(b.key, { type: "json" })) as Row | null;
      if (!row) return null;
      if (isPurged(major, row)) { await store.delete(b.key); return null; }
      return { ...row, h: rowTag(b.key.slice(prefix.length)) };
    })
  );
  return rows
    .filter((r): r is Row & { id: string } => r !== null)
    .sort(order);
}

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const major = cleanMajor(url.searchParams.get("v"));
    try {
      return Response.json({ ok: true, rows: await readBoard(major) });
    } catch (err) {
      console.error("board read failed", err);
      return Response.json({ ok: false, error: "read failed" }, { status: 500 });
    }
  }

  if (req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return Response.json({ ok: false, error: "bad json" }, { status: 400 });
    }

    /* Is this a real code? Answered without the id ever leaving the server. */
    if (body.check !== undefined) {
      const code = cleanId(body.check);
      if (!code) return Response.json({ ok: true, exists: false });
      try {
        await claimFor(code);
        const hit = await lookup(code);
        return Response.json({ ok: true, exists: !!hit, name: hit ? hit.name : "", ship: hit ? hit.ship : "" });
      } catch (err) {
        console.error("check failed", err);
        return Response.json({ ok: false, error: "check failed" }, { status: 500 });
      }
    }

    /* A client saying it exists, with the name and hull it goes by. */
    if (body.register !== undefined) {
      const rid = cleanId(body.id);
      if (!rid) return Response.json({ ok: false, error: "bad id" }, { status: 400 });
      const name = String(body.name ?? "").trim() ? cleanName(body.name) : "";
      const rship = SHIPS.includes(String(body.ship)) ? String(body.ship) : "BLUE";
      try {
        const store = getStore(STORE);
        const prev = (await store.get(PLAYERS + rid, { type: "json" })) as Player | null;
        if (!prev || prev.name !== name || prev.ship !== rship) {
          await store.setJSON(PLAYERS + rid, { name: name || (prev ? prev.name : ""), ship: rship, at: Date.now() });
        }
        await claimFor(rid);
        return Response.json({ ok: true });
      } catch (err) {
        console.error("register failed", err);
        return Response.json({ ok: false, error: "register failed" }, { status: 500 });
      }
    }

    /* Recovering a code on a device that already had an id. Whatever that
     * device had on the board goes with it: the better of the two rows ends
     * up under the code, and the old id's row and registration are removed,
     * so the same player never sits on the board twice. Only the device
     * holding the old id can ask - ids are no longer published - and it has
     * just proved it knows the new one. */
    if (body.merge !== undefined) {
      const to = cleanId(body.id), from = cleanId(body.from);
      const mmajor = cleanMajor(body.v);
      if (!to || !from || to === from) {
        return Response.json({ ok: false, error: "bad merge" }, { status: 400 });
      }
      try {
        const store = getStore(STORE);
        const prefix = `v${mmajor}/`;
        const old = (await store.get(prefix + from, { type: "json" })) as Row | null;
        const have = (await store.get(prefix + to, { type: "json" })) as Row | null;
        const reg = (await store.get(PLAYERS + to, { type: "json" })) as Player | null;
        if (old) {
          if (better(old, have)) {
            const name = (have && have.name) || (reg && reg.name) || old.name;
            await store.setJSON(prefix + to, { ...old, name });
          }
          await store.delete(prefix + from);
        }
        const oreg = (await store.get(PLAYERS + from, { type: "json" })) as Player | null;
        if (oreg) {
          if (!reg) await store.setJSON(PLAYERS + to, oreg);
          await store.delete(PLAYERS + from);
        }
        await claimFor(to);
        return Response.json({ ok: true, rows: await readBoard(mmajor) });
      } catch (err) {
        console.error("merge failed", err);
        return Response.json({ ok: false, error: "merge failed" }, { status: 500 });
      }
    }

    const id = cleanId(body.id);
    const major = cleanMajor(body.v);
    const ship = SHIPS.includes(String(body.ship)) ? String(body.ship) : "BLUE";
    let row: Row;
    if (body.kills !== undefined) {
      /* The endless game: kills, and seconds lasted. Bounds only throw out
       * garbage - ten million seconds is about four months, a hundred
       * million kills is a run nobody will have. */
      const kills = cleanInt(body.kills, 0, 100_000_000);
      const time = cleanInt(body.time, 0, 10_000_000);
      if (!id || kills === null || time === null) {
        return Response.json({ ok: false, error: "bad run" }, { status: 400 });
      }
      row = { name: cleanName(body.name), kills, time, ship, at: Date.now() };
    } else {
      /* Void Runner: wave, then score. Waves carry on past 100 into insanity,
       * so the bounds only throw out garbage - they never encode the game. */
      const wave = cleanInt(body.wave, 1, 100_000);
      const score = cleanInt(body.score, 0, 1_000_000_000);
      if (!id || wave === null || score === null) {
        return Response.json({ ok: false, error: "bad score" }, { status: 400 });
      }
      row = { name: cleanName(body.name), wave, score, ship, at: Date.now() };
    }

    try {
      await claimFor(id);
      const store = getStore(STORE);
      const key = `v${major}/${id}`;
      const prev = (await store.get(key, { type: "json" })) as Row | null;
      /* Keep the better run. A name is who you are, so it follows you onto
       * whatever run is on the board; a hull belongs to the run that earned
       * the place, so repainting and then posting a WORSE run must not
       * recolour the record that is still standing. The colour changes when,
       * and only when, a better run replaces it. */
      if (better(row, prev)) {
        await store.setJSON(key, row);
      } else if (prev && prev.name !== row.name) {
        await store.setJSON(key, { ...prev, name: row.name });
      }
      return Response.json({ ok: true, rows: await readBoard(major) });
    } catch (err) {
      console.error("score write failed", err);
      return Response.json({ ok: false, error: "write failed" }, { status: 500 });
    }
  }

  return Response.json({ ok: false, error: "method" }, { status: 405 });
};

export const config: Config = {
  path: "/api/scores",
  method: ["GET", "POST"],
};
