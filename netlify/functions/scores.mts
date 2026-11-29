import { getStore } from "@netlify/blobs";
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

async function readBoard(major: string) {
  const store = getStore(STORE);
  const prefix = `v${major}/`;
  const { blobs } = await store.list({ prefix });
  const rows = await Promise.all(
    blobs.slice(0, MAX_ROWS).map(async (b) => {
      const row = (await store.get(b.key, { type: "json" })) as Row | null;
      if (!row) return null;
      if (isPurged(major, row)) { await store.delete(b.key); return null; }
      return { ...row, id: b.key.slice(prefix.length) };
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
