import { admin, cors, getUser, hmacHex, json, safeEqual } from "../_shared/utils.ts";

// Called by the browser after Razorpay Checkout succeeds. This only records "signature verified".
// Access is granted by finalize_order() once the webhook has ALSO confirmed capture.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const user = await getUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);

  let b: any;
  try { b = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = b ?? {};
  if (![oid, pid, sig].every((x) => typeof x === "string" && x.length > 5 && x.length < 200)) {
    return json({ error: "Invalid payment details." }, 400);
  }

  // The order must belong to the logged-in student
  const { data: order } = await admin.from("orders").select("*")
    .eq("razorpay_order_id", oid).eq("user_id", user.id).maybeSingle();
  if (!order) return json({ error: "Order not found." }, 404);
  if (order.status === "completed" || order.status === "duplicate") return json({ status: order.status });

  const expected = await hmacHex(Deno.env.get("RAZORPAY_KEY_SECRET")!, `${oid}|${pid}`);
  if (!safeEqual(expected, sig)) return json({ error: "Payment signature could not be verified." }, 400);

  if (order.razorpay_payment_id && order.razorpay_payment_id !== pid) {
    await admin.from("orders").update({ status: "mismatch" }).eq("id", order.id);
    return json({ error: "Payment details do not match. Please contact support." }, 409);
  }
  const { error } = await admin.from("orders")
    .update({ signature_verified: true, razorpay_payment_id: pid }).eq("id", order.id);
  if (error) return json({ error: "Could not record payment." }, 500);

  const { data: status, error: fe } = await admin.rpc("finalize_order", { p_razorpay_order_id: oid });
  if (fe) return json({ error: "Could not finish enrollment." }, 500);
  return json({ status }); // 'completed' or 'pending' (waiting for the webhook)
});
