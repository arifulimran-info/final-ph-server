import "dotenv/config";
import express from "express";
import cors from "cors";
import sslcommerz from "./sslcommerz.js";
import extra from "./extra.js";
import Stripe from "stripe";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const { PORT = 5000, MONGODB_URI, CLIENT_URL, STRIPE_SECRET_KEY } = process.env;
const db = new MongoClient(MONGODB_URI).db("caterpro");
const packages = db.collection("packages");
const bookings = db.collection("bookings");
const payments = db.collection("payments");
const stripe = new Stripe(STRIPE_SECRET_KEY);
const jwks = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`));
const app = express();
app.use(cors({ origin: CLIENT_URL }), express.json());

const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const oid = (id) =>
  ObjectId.isValid(id) ? new ObjectId(id) : fail(400, "Invalid id");

// Verify the JWT, then read the role from the database so changes apply at once
const auth =
  (...roles) =>
  async (req, res, next) => {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) fail(401, "Unauthorized");
    const { payload } = await jwtVerify(token, jwks, {
      issuer: CLIENT_URL,
      audience: CLIENT_URL,
    }).catch(() => fail(401, "Invalid token"));
    const user = await db.collection("user").findOne({ _id: oid(payload.sub) });
    if (
      !user ||
      user.active === false ||
      (roles.length && !roles.includes(user.role))
    )
      fail(403, "Forbidden");
    req.user = { id: payload.sub, name: user.name, role: user.role };
    next();
  };

app.get("/", (req, res) => res.json({ name: "CaterPro API", status: "ok" }));

app.get("/packages", async (req, res) => {
  const { search = "", category, min, max, sort, page = 1 } = req.query;
  const query = {
    name: {
      $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      $options: "i",
    },
    hidden: { $ne: true },
  };
  if (category) query.category = String(category);
  if (min || max)
    query.price = {
      ...(min && { $gte: Number(min) }),
      ...(max && { $lte: Number(max) }),
    };
  const current = Math.max(1, Number(page) || 1);
  const order =
    sort === "desc"
      ? { price: -1 }
      : sort === "asc"
        ? { price: 1 }
        : { _id: -1 };
  const items = await packages
    .find(query)
    .sort(order)
    .skip((current - 1) * 9)
    .limit(9)
    .toArray();
  res.json({ items, total: await packages.countDocuments(query) });
});

app.get("/packages/:id", async (req, res) => {
  const pkg =
    (await packages.findOne({
      _id: oid(req.params.id),
      hidden: { $ne: true },
    })) ?? fail(404, "Not found");
  const business = await db.collection("user").findOne(
    { _id: oid(pkg.managerId) },
    {
      projection: {
        _id: 0,
        businessName: 1,
        description: 1,
        phone: 1,
        address: 1,
      },
    },
  );
  res.json({ ...pkg, business });
});

app.post("/packages", auth("manager"), async (req, res) => {
  const { name, description, category, image, images, price, minGuests, menu } =
    req.body;
  if (
    !name ||
    !category ||
    !(price > 0) ||
    !(minGuests > 0) ||
    !Array.isArray(menu) ||
    !menu.length
  )
    fail(400, "Missing or invalid fields");
  const doc = {
    name,
    description,
    category,
    image,
    images: [].concat(images || []),
    price: Number(price),
    minGuests: Number(minGuests),
    menu,
    managerId: req.user.id,
  };
  res.status(201).json(await packages.insertOne(doc));
});

app.post("/bookings", auth("customer"), async (req, res) => {
  const { packageId, eventType, eventDate, location, guests, notes } = req.body;
  const pkg =
    (await packages.findOne({ _id: oid(packageId), hidden: { $ne: true } })) ??
    fail(404, "Package not found");
  if (!eventType || !location || !(new Date(eventDate) > new Date()))
    fail(400, "Enter a location and a future date");
  if (!Number.isInteger(guests) || guests < pkg.minGuests)
    fail(400, `Minimum guests: ${pkg.minGuests}`);
  // The total is always calculated here, never taken from the client
  await bookings.insertOne({
    packageId: pkg._id,
    packageName: pkg.name,
    price: pkg.price,
    menu: pkg.menu,
    managerId: pkg.managerId,
    customerId: req.user.id,
    customerName: req.user.name,
    eventType,
    eventDate,
    location,
    guests,
    notes,
    total: pkg.price * guests,
    status: "Pending",
    paymentStatus: "Pending",
    createdAt: new Date(),
  });
  res.status(201).json({ ok: true });
});

app.get("/bookings", auth("customer", "manager", "admin"), async (req, res) => {
  const key = req.user.role === "manager" ? "managerId" : "customerId";
  res.json(
    await bookings
      .find(req.user.role === "admin" ? {} : { [key]: req.user.id })
      .sort({ createdAt: -1 })
      .toArray(),
  );
});

const flow = {
  Pending: ["Confirmed", "Rejected"],
  Confirmed: ["Preparation"],
  Preparation: ["In Progress"],
  "In Progress": ["Completed"],
};
app.patch(
  "/bookings/:id/status",
  auth("manager", "customer"),
  async (req, res) => {
    const { status } = req.body;
    const manager = req.user.role === "manager";
    const filter = {
      _id: oid(req.params.id),
      [manager ? "managerId" : "customerId"]: req.user.id,
    };
    const booking = (await bookings.findOne(filter)) ?? fail(404, "Not found");
    const allowed = manager
      ? (flow[booking.status] ?? [])
      : booking.status === "Pending"
        ? ["Cancelled"]
        : [];
    if (!allowed.includes(status)) fail(400, "Status change not allowed");
    await bookings.updateOne(
      { ...filter, status: booking.status },
      { $set: { status } },
    );
    if (manager)
      await db.collection("notifications").insertOne({
        userId: booking.customerId,
        text: `${booking.packageName}: ${status}`,
      });
    res.json({ ok: true });
  },
);

app.post("/bookings/:id/pay", auth("customer"), async (req, res) => {
  const booking = await bookings.findOne({
    _id: oid(req.params.id),
    customerId: req.user.id,
  });
  if (booking?.status !== "Completed" || booking.paymentStatus !== "Pending")
    fail(400, "Payment not available");
  if (booking.sessionId) {
    // reuse an open session to avoid paying twice
    const old = await stripe.checkout.sessions.retrieve(booking.sessionId);
    if (old.status === "open") return res.json({ url: old.url });
    if (old.status === "expired")
      await payments.updateOne(
        { transactionId: old.id },
        {
          $setOnInsert: {
            bookingId: booking._id,
            managerId: booking.managerId,
            customerId: req.user.id,
            amount: booking.total,
            method: "Stripe",
            status: "Failed",
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );
    if (old.payment_status === "paid") fail(400, "Already paid, please verify");
  }
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "bdt",
          unit_amount: Math.round(booking.total * 100),
          product_data: { name: booking.packageName },
        },
      },
    ],
    metadata: { bookingId: String(booking._id) },
    success_url: `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${CLIENT_URL}/dashboard/customer/bookings`,
  });
  await bookings.updateOne(
    { _id: booking._id },
    { $set: { sessionId: session.id } },
  );
  res.json({ url: session.url });
});

app.post("/payments/verify", auth("customer"), async (req, res) => {
  const session = await stripe.checkout.sessions.retrieve(
    String(req.body.sessionId),
  );
  const booking = await bookings.findOne({
    _id: oid(session.metadata.bookingId),
    customerId: req.user.id,
  });
  if (!booking || session.payment_status !== "paid")
    fail(400, "Payment not verified");
  await payments.updateOne(
    { transactionId: session.payment_intent },
    {
      $setOnInsert: {
        bookingId: booking._id,
        managerId: booking.managerId,
        customerId: req.user.id,
        amount: session.amount_total / 100,
        method: "Stripe",
        status: "Paid",
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
  await bookings.updateOne(
    { _id: booking._id, paymentStatus: { $ne: "Refunded" } },
    { $set: { paymentStatus: "Paid" } },
  );
  await db.collection("notifications").insertOne({
    userId: req.user.id,
    text: `${booking.packageName}: payment successful`,
  });
  res.json({ ok: true });
});

sslcommerz(app, { db, auth, oid, fail });
extra(app, { db, auth, oid, fail, stripe });
app.use((err, req, res, next) =>
  res
    .status(err.status || 500)
    .json({ message: err.status ? err.message : "Server error" }),
);
payments
  .createIndex({ transactionId: 1 }, { unique: true })
  .catch((e) => console.error(e.message));
// Vercel runs the exported app as a serverless function, so only listen locally
if (!process.env.VERCEL)
  app.listen(PORT, () => console.log(`API running on ${PORT}`));
export default app;
