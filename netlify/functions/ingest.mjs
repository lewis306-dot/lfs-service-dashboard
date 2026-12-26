import { getStore } from "@netlify/blobs";
import { forgetOldTries } from "../lib/service-dash-access.mjs";

// POST the dashboard snapshot { period, source, sample, store, expense, open, metrics, elr, prev, advisors, daily }
// with header x-ingest-token. The snapshot replaces the stored feed whole — the board renders exactly this shape.
export default async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  // Token model (fixed Dec 26, 2026 after repeated 401s): the LIVE token sits
  // in Blobs ('ingest-token') and is read fresh per request; the env var is
  // the MASTER token, always accepted as a fallback, and can rotate the live
  // token without a redeploy via the x-set-ingest-token header. A deployed
  // function only sees the env value from its last deploy — that desync was
  // the 401 loop. 401s report token lengths only, never values.
  const store0 = getStore("lfs-service-dashboard");
  const sent = (req.headers.get("x-ingest-token") || "").trim();
  const master = (process.env.SERVICE_DASH_INGEST_TOKEN || "").trim();
  let live = "";
  try { const t = await store0.get("ingest-token"); if (t) live = String(t).trim(); } catch {}
  const expected = live || master;
  if (!expected && !master) return new Response("INGEST_TOKEN is not set on the site.", { status: 500 });
  const setTo = (req.headers.get("x-set-ingest-token") || "").trim();
  if (setTo) {
    if (!master || sent !== master)
      return Response.json({ ok: false, error: "Unauthorized.", sentLength: sent.length, expectedLength: master.length }, { status: 401 });
    await store0.set("ingest-token", setTo);
    return Response.json({ ok: true, tokenUpdated: true, tokenLength: setTo.length });
  }
  if (sent !== expected && sent !== master)
    return Response.json({ ok: false, error: "Unauthorized.", sentLength: sent.length, expectedLength: expected.length }, { status: 401 });

  let payload;
  try { payload = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  if (!payload || typeof payload !== "object" || !payload.store || !Array.isArray(payload.advisors))
    return new Response("Expected a snapshot with store and advisors", { status: 400 });

  payload.generatedAt = new Date().toISOString();
  const store = getStore("lfs-service-dashboard");
  await store.setJSON("feed", payload);
  try { await forgetOldTries(); } catch {}
  return Response.json({ ok: true, period: payload.period || "", advisors: payload.advisors.length, sample: payload.sample || [] });
};
