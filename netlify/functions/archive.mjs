import { getStore } from "@netlify/blobs";
import { same, json } from "../lib/auth.mjs";
import { hasAccess } from "../lib/service-dash-access.mjs";

// Month archive for the Lewis Ford Service Dashboard (built Jan 1, 2027, Shelby's request —
// same pattern as the Manager Scoreboard and Sales board archives).
// Blobs store "lfs-service-dashboard" (shared with the live feed; the live "feed" key is never touched here):
//   archive/<YYYY-MM>                        -> the final month-end snapshot payload
//   archive/<YYYY-MM>/recalc-<start>_<end>   -> a recalculated payload for a custom date range
//   archive-requests                         -> [{id, month, start, end, status, requestedAt, doneAt}]
// Routes (path /.netlify/functions/archive):
//   GET  ?month=YYYY-MM[&range=<start>_<end>]   header x-view-token   -> the stored payload
//   GET  ?month=YYYY-MM&list=1                  header x-view-token   -> {snapshot, recalcs:[{start,end}]}
//   POST {type:"recalc-request", month, start, end}        x-view-token   -> record a recalculation request
//   POST {type:"snapshot", month, payload}                 x-ingest-token -> store the final snapshot
//   POST {type:"recalc-result", month, start, end, payload} x-ingest-token -> store a recalc variant, mark its request done
//   GET  ?requests=pending                                 x-ingest-token -> pending recalc requests
// Write auth mirrors ingest: the live token in Blobs ('ingest-token') is expected, the
// SERVICE_DASH_INGEST_TOKEN env var is the master and is always accepted. 401s report lengths only.

const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const store = () => getStore("lfs-service-dashboard");

async function ingestAuth(req) {
  const sent = (req.headers.get("x-ingest-token") || "").trim();
  const master = (process.env.SERVICE_DASH_INGEST_TOKEN || "").trim();
  let live = "";
  try { const t = await store().get("ingest-token"); if (t) live = String(t).trim(); } catch {}
  const expected = live || master;
  return { ok: same(sent, expected) || (master && same(sent, master)), sentLength: sent.length, expectedLength: expected.length };
}

const snapKey = (month) => `archive/${month}`;
const recalcKey = (month, start, end) => `archive/${month}/recalc-${start}_${end}`;

export default async (req) => {
  const url = new URL(req.url);
  const data = store();

  if (req.method === "GET" && url.searchParams.get("requests") === "pending") {
    const auth = await ingestAuth(req);
    if (!auth.ok) return json({ error: "Unauthorized.", sentLength: auth.sentLength, expectedLength: auth.expectedLength }, 401);
    const reqs = (await data.get("archive-requests", { type: "json" }).catch(() => null)) || [];
    return json({ ok: true, pending: reqs.filter((r) => r.status === "pending") });
  }

  if (req.method === "GET") {
    if (!hasAccess(req)) return json({ error: "Unauthorized." }, 401);
    const month = url.searchParams.get("month") || "";
    if (!MONTH.test(month)) return json({ error: "Bad month." }, 400);
    if (url.searchParams.get("list")) {
      const snapshot = Boolean(await data.getMetadata(snapKey(month)).catch(() => null));
      const { blobs } = await data.list({ prefix: `archive/${month}/recalc-` });
      const recalcs = blobs.map((b) => {
        const m = b.key.match(/recalc-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/);
        return m ? { start: m[1], end: m[2] } : null;
      }).filter(Boolean);
      return json({ ok: true, month, snapshot, recalcs });
    }
    const range = url.searchParams.get("range") || "";
    let key = snapKey(month);
    if (range) {
      const [start, end] = range.split("_");
      if (!DATE.test(start || "") || !DATE.test(end || "")) return json({ error: "Bad range." }, 400);
      key = recalcKey(month, start, end);
    }
    const payload = await data.get(key, { type: "json" }).catch(() => null);
    if (!payload) return json({ error: "No archived data for that month." }, 404);
    return json(payload);
  }

  if (req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "Bad JSON." }, 400); }

    if (body && body.type === "recalc-request") {
      if (!hasAccess(req)) return json({ error: "Unauthorized." }, 401);
      const { month, start, end } = body;
      if (!MONTH.test(month || "") || !DATE.test(start || "") || !DATE.test(end || "") || start > end)
        return json({ error: "Bad month or range." }, 400);
      if (!start.startsWith(month) || !end.startsWith(month))
        return json({ error: "Range must sit inside the archived month." }, 400);
      const reqs = (await data.get("archive-requests", { type: "json" }).catch(() => null)) || [];
      const dupe = reqs.find((r) => r.month === month && r.start === start && r.end === end && r.status === "pending");
      if (dupe) return json({ ok: true, alreadyPending: true, id: dupe.id });
      const entry = { id: `${Date.now()}`, month, start, end, status: "pending", requestedAt: new Date().toISOString(), doneAt: null };
      reqs.push(entry);
      await data.setJSON("archive-requests", reqs);
      return json({ ok: true, id: entry.id });
    }

    if (body && (body.type === "snapshot" || body.type === "recalc-result")) {
      const auth = await ingestAuth(req);
      if (!auth.ok) return json({ error: "Unauthorized.", sentLength: auth.sentLength, expectedLength: auth.expectedLength }, 401);
      const { month, payload } = body;
      if (!MONTH.test(month || "") || !payload || !payload.store || !Array.isArray(payload.advisors))
        return json({ error: "Expected a month and a snapshot payload with store and advisors." }, 400);
      payload.generatedAt = new Date().toISOString();
      payload.archiveOf = month;
      if (body.type === "snapshot") {
        await data.setJSON(snapKey(month), payload);
        return json({ ok: true, archived: month });
      }
      const { start, end } = body;
      if (!DATE.test(start || "") || !DATE.test(end || "")) return json({ error: "Bad range." }, 400);
      payload.archiveRange = [start, end];
      await data.setJSON(recalcKey(month, start, end), payload);
      const reqs = (await data.get("archive-requests", { type: "json" }).catch(() => null)) || [];
      const hit = reqs.find((r) => r.month === month && r.start === start && r.end === end && r.status === "pending");
      if (hit) { hit.status = "done"; hit.doneAt = new Date().toISOString(); await data.setJSON("archive-requests", reqs); }
      return json({ ok: true, archived: month, range: [start, end] });
    }

    return json({ error: "Unknown archive request." }, 400);
  }

  return json({ error: "Method not allowed." }, 405);
};
