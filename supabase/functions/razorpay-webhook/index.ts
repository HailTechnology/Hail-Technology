import { admin, hmacHex, safeEqual } from "../_shared/utils.ts";

// Razorpay -> server. No user login here; trust comes ONLY from the HMAC signature of the raw body.
// Enable these events in the Razorpay dashboard: payment.captured, payment.failed, refund.processed.
Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await req.text(); // raw body is required for the signature check
  const sig = req.headers.get("x-razorpay-signature") ?? "";
  const expected = await hmacHex(Deno.env.get("RAZORPAY_WEBHOOK_SECRET")!, raw);
  if (!sig || !safeEqual(expected, sig)) return new Response("Invalid signature", { status: 400 });

  let evt: any;
  try { evt = JSON.parse(raw); } catch { return new Response("Bad JSON", { status: 400 }); }

  // Every step below is idempotent, so a retry after a failure is always safe.
  // The event is logged only AFTER it is fully handled (FIX: logging first made failed events un-retryable).
  const done = async () => {
    const id = req.headers.get("x-razorpay-event-id");
    if (id) await admin.from("webhook_events").upsert({ event_id: id, event: evt.event }, { onConflict: "event_id", ignoreDuplicates: true });
    return new Response("OK", { status: 200 });
  };
  const fail = (m: unknown) => { console.error("webhook error", m); return new Response("Server error", { status: 500 }); }; // Razorpay retries

  // ---- Refunds: a full refund removes access (FIX: refunded students used to keep access) ----
  if (evt.event === "refund.processed") {
    const rf = evt?.payload?.refund?.entity;
    if (!rf?.payment_id) return new Response("Ignored", { status: 200 });
    const { data: ord } = await admin.from("orders").select("id,amount_paise").eq("razorpay_payment_id", rf.payment_id).maybeSingle();
    if (!ord) return new Response("Unknown payment", { status: 200 });
    if (rf.amount >= ord.amount_paise) {
      const { error } = await admin.rpc("revoke_for_refund", { p_payment_id: rf.payment_id });
      if (error) return fail(error);
    } else {
      console.warn("Partial refund on payment", rf.payment_id, "- adjust access manually in the admin page");
    }
    return done();
  }

  const pay = evt?.payload?.payment?.entity;
  if (!pay?.order_id) return new Response("Ignored", { status: 200 });
  const { data: order } = await admin.from("orders").select("*").eq("razorpay_order_id", pay.order_id).maybeSingle();
  if (!order) return new Response("Unknown order", { status: 200 });

  if (evt.event === "payment.failed") {
    // Only an order that is still open is marked failed; a later successful retry can still complete it.
    if (order.status === "created") await admin.from("orders").update({ status: "failed" }).eq("id", order.id);
    return done();
  }

  if (evt.event === "payment.captured") {
    const flagMismatch = async () => {
      // FIX: never downgrade an order that is already completed or refunded.
      if (!["completed", "refunded", "duplicate"].includes(order.status)) {
        await admin.from("orders").update({ status: "mismatch" }).eq("id", order.id);
      }
      return done();
    };
    // The money amount and currency must match what the SERVER priced.
    if (pay.status !== "captured" || pay.amount !== order.amount_paise || pay.currency !== order.currency) return flagMismatch();
    if (order.razorpay_payment_id && order.razorpay_payment_id !== pay.id) return flagMismatch();

    const { error } = await admin.from("orders")
      .update({ webhook_captured: true, razorpay_payment_id: pay.id }).eq("id", order.id);
    if (error) return fail(error);
    const { error: fe } = await admin.rpc("finalize_order", { p_razorpay_order_id: pay.order_id });
    if (fe) return fail(fe);
  }
  return done();
});
