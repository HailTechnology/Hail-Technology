import { admin, cors, getUser, json } from "../_shared/utils.ts";

// PRICES LIVE HERE, ON THE SERVER. The browser only says WHICH tracks it wants.
// Cost of owning n tracks in ONE domain: 1 = Rs 599, 2 = Rs 999 (same-domain combo).
const COST_PAISE = [0, 59900, 99900];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const user = await getUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);

  let body: { track_slugs?: unknown };
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const slugs = Array.isArray(body.track_slugs) ? [...new Set(body.track_slugs.map(String))] : [];
  if (slugs.length < 1 || slugs.length > 2) return json({ error: "Choose one or two tracks." }, 400);

  // Requested tracks (must exist and be active)
  const { data: tracks, error: te } = await admin.from("tracks")
    .select("id,slug,domain,title").in("slug", slugs).eq("is_active", true);
  if (te) return json({ error: "Could not load tracks." }, 500);
  if (!tracks || tracks.length !== slugs.length) return json({ error: "Unknown track." }, 400);

  // What the student already owns (active)
  const { data: owned, error: oe } = await admin.from("enrollments")
    .select("track_id, tracks(domain)").eq("user_id", user.id).eq("status", "active");
  if (oe) return json({ error: "Could not check your enrollments." }, 500);
  const ownedIds = new Set((owned ?? []).map((r: any) => r.track_id));
  if (tracks.some((t) => ownedIds.has(t.id))) return json({ error: "You are already enrolled in this track." }, 409);

  // Price per domain = cost(already owned + requested) - cost(already owned)
  const domains = new Set(tracks.map((t) => t.domain));
  let amount = 0;
  for (const d of domains) {
    const have = (owned ?? []).filter((r: any) => r.tracks?.domain === d).length;
    const want = tracks.filter((t) => t.domain === d).length;
    if (have + want > 2) return json({ error: "Maximum two tracks per domain." }, 400);
    amount += COST_PAISE[have + want] - COST_PAISE[have];
  }
  if (amount <= 0) return json({ error: "Nothing to pay for." }, 400);

  // Abuse limit: at most 10 new orders per student per hour (stops order-spamming against Razorpay).
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await admin.from("orders").select("id", { count: "exact", head: true })
    .eq("user_id", user.id).gt("created_at", hourAgo);
  if ((count ?? 0) >= 10) return json({ error: "Too many attempts. Please try again in an hour." }, 429);

  const trackIds = tracks.map((t) => t.id).sort();
  const keyId = Deno.env.get("RAZORPAY_KEY_ID")!, keySecret = Deno.env.get("RAZORPAY_KEY_SECRET")!;
  const reply = (orderId: string) => json({
    order_id: orderId, amount, currency: "INR", key_id: keyId,
    description: tracks.map((t) => t.title).join(" + "), email: user.email,
  });

  // Duplicate protection: reuse a still-open order (last 30 min) for the same tracks and amount
  const since = new Date(Date.now() - 30 * 60_000).toISOString();
  const { data: open } = await admin.from("orders").select("razorpay_order_id,track_ids,amount_paise")
    .eq("user_id", user.id).eq("status", "created").gt("created_at", since);
  const same = (open ?? []).find((o: any) =>
    o.amount_paise === amount && JSON.stringify([...o.track_ids].sort()) === JSON.stringify(trackIds));
  if (same) return reply(same.razorpay_order_id);

  // Create the order at Razorpay (payment_capture: 1 = auto-capture)
  const rz = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${keyId}:${keySecret}`) },
    body: JSON.stringify({
      amount, currency: "INR", payment_capture: 1,
      receipt: crypto.randomUUID().replaceAll("-", "").slice(0, 32),
      notes: { user_id: user.id, tracks: slugs.join(",") },
    }),
  });
  if (!rz.ok) { console.error("razorpay order failed", rz.status, await rz.text()); return json({ error: "Could not start payment. Please try again." }, 502); }
  const order = await rz.json();

  const { error: ie } = await admin.from("orders").insert({
    user_id: user.id, track_ids: trackIds, amount_paise: amount, currency: "INR", razorpay_order_id: order.id,
  });
  if (ie) { console.error(ie); return json({ error: "Could not save your order." }, 500); }
  return reply(order.id);
});
