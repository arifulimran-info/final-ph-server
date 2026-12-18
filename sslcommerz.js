import express from "express";
import { randomUUID } from "node:crypto";

export default function sslcommerz(app, { db, auth, oid, fail }) {
  const {
    SSLC_STORE_ID,
    SSLC_STORE_PASSWORD,
    SSLC_LIVE,
    SERVER_URL,
    CLIENT_URL,
  } = process.env;
  const host =
    SSLC_LIVE === "true"
      ? "https://securepay.sslcommerz.com"
      : "https://sandbox.sslcommerz.com";
  const bookings = db.collection("bookings");
  const payments = db.collection("payments");
  const form = express.urlencoded({ extended: false });
  const back = (res, status) =>
    res.redirect(303, `${CLIENT_URL}/payment/result?status=${status}`);

  app.post("/bookings/:id/pay-mobile", auth("customer"), async (req, res) => {
    const booking = await bookings.findOne({
      _id: oid(req.params.id),
      customerId: req.user.id,
    });
    if (booking?.status !== "Completed" || booking.paymentStatus !== "Pending")
      fail(400, "Payment not available");
    const user = await db.collection("user").findOne({ _id: oid(req.user.id) });
    if (!user.phone) fail(400, "Add your phone number in Profile first");
    const tranId = `CP-${randomUUID().slice(0, 18)}`;
    const body = new URLSearchParams({
      store_id: SSLC_STORE_ID,
      store_passwd: SSLC_STORE_PASSWORD,
      total_amount: booking.total,
      currency: "BDT",
      tran_id: tranId,
      success_url: `${SERVER_URL}/sslc/success`,
      fail_url: `${SERVER_URL}/sslc/fail`,
      cancel_url: `${SERVER_URL}/sslc/fail`,
      ipn_url: `${SERVER_URL}/sslc/ipn`,
      cus_name: user.name,
      cus_email: user.email,
      cus_phone: user.phone,
      cus_add1: user.address || "Dhaka",
      cus_city: "Dhaka",
      cus_country: "Bangladesh",
      shipping_method: "NO",
      product_name: booking.packageName,
      product_category: "Catering",
      product_profile: "general",
    });
    const data = await (
      await fetch(`${host}/gwprocess/v4/api.php`, { method: "POST", body })
    ).json();
    if (data.status !== "SUCCESS")
      fail(502, data.failedreason || "Could not start payment");
    await payments.insertOne({
      transactionId: tranId,
      bookingId: booking._id,
      managerId: booking.managerId,
      customerId: req.user.id,
      amount: booking.total,
      method: "SSLCommerz",
      status: "Pending",
      createdAt: new Date(),
    });
    res.json({ url: data.GatewayPageURL });
  });

  // Never trust the posted data: confirm it with the SSLCommerz validation API
  async function confirm({ tran_id, val_id }) {
    const payment = await payments.findOne({
      transactionId: String(tran_id),
      method: "SSLCommerz",
    });
    if (!payment || !val_id) return false;
    if (payment.status === "Paid") return true;
    const query = new URLSearchParams({
      val_id,
      store_id: SSLC_STORE_ID,
      store_passwd: SSLC_STORE_PASSWORD,
      format: "json",
    });
    const data = await (
      await fetch(`${host}/validator/api/validationserverAPI.php?${query}`)
    ).json();
    const valid =
      ["VALID", "VALIDATED"].includes(data.status) &&
      data.tran_id === payment.transactionId &&
      data.currency_type === "BDT" &&
      Number(data.currency_amount) === payment.amount;
    if (!valid) return false;
    const update = await bookings.updateOne(
      { _id: payment.bookingId, paymentStatus: "Pending" },
      { $set: { paymentStatus: "Paid" } },
    );
    await payments.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: update.modifiedCount ? "Paid" : "Duplicate",
          channel: data.card_type,
        },
      },
    );
    return true;
  }

  app.post("/sslc/success", form, async (req, res) =>
    back(res, (await confirm(req.body)) ? "success" : "failed"),
  );
  app.post("/sslc/ipn", form, async (req, res) => {
    await confirm(req.body);
    res.sendStatus(200);
  });
  app.post("/sslc/fail", form, async (req, res) => {
    await payments.updateOne(
      { transactionId: String(req.body.tran_id), status: "Pending" },
      { $set: { status: "Failed" } },
    );
    back(res, "failed");
  });
}
