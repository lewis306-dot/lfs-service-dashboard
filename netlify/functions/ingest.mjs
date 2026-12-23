import { getStore } from "@netlify/blobs";
import { forgetOldTries } from "../lib/service-dash-access.mjs";

// POST the dashboard snapshot { period, source, sample, store, expense, open, metrics, elr, prev, advisors, daily }
// with header x-ingest-token. The snapshot replaces the stored feed whole — the board renders exactly this shape.
export default async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = req.headers.get("x-ingest-token") || "";
  if (!process.env.SERVICE_DASH_INGEST_TOKEN || token !== process.env.SERVICE_DASH_INGEST_TOKEN)
    return new Response("Unauthorized", { status: 401 });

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
