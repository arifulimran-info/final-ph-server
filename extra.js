export default function extra(app, { db, auth, oid, fail, stripe }) {
  const c = (n) => db.collection(n);
  const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const scope = (u) =>
    u.role === "admin"
      ? {}
      : u.role === "manager"
        ? { managerId: u.id }
        : { customerId: u.id };
  const own = (req) => ({
    _id: oid(req.params.id),
    ...(req.user.role === "manager" && { managerId: req.user.id }),
  });

  app.get("/my-packages", auth("manager", "admin"), async (req, res) =>
    res.json(await c("packages").find(scope(req.user)).toArray()),
  );

  app.put("/packages/:id", auth("manager", "admin"), async (req, res) => {
    const {
      name,
      description,
      category,
      image,
      images,
      price,
      minGuests,
      menu,
      hidden,
    } = req.body;
    if (!name || !category || !(price > 0) || !(minGuests > 0) || !menu?.length)
      fail(400, "Missing or invalid fields");
    const r = await c("packages").updateOne(own(req), {
      $set: {
        name,
        description,
        category,
        image,
        images: [].concat(images || []),
        price: +price,
        minGuests: +minGuests,
        menu,
        hidden: !!hidden,
      },
    });
    if (!r.matchedCount) fail(404, "Not found");
    res.json({ ok: true });
  });

  // Bookings keep their own snapshot, so deleting a package does not alter history
  app.delete("/packages/:id", auth("manager", "admin"), async (req, res) => {
    await c("packages").deleteOne(own(req));
    res.json({ ok: true });
  });

  app.get("/users", auth("admin"), async (req, res) => {
    const q = { $regex: escape(req.query.search ?? ""), $options: "i" };
    res.json(
      await c("user")
        .find({ $or: [{ name: q }, { email: q }] })
        .limit(100)
        .toArray(),
    );
  });

  app.patch("/users/:id", auth("admin"), async (req, res) => {
    const { role, active } = req.body;
    if (req.params.id === req.user.id)
      fail(400, "You cannot change your own account");
    const set = {
      ...(["admin", "manager", "customer"].includes(role) && { role }),
      ...(typeof active === "boolean" && { active }),
    };
    if (!Object.keys(set).length) fail(400, "Nothing to change");
    await c("user").updateOne({ _id: oid(req.params.id) }, { $set: set });
    res.json({ ok: true });
  });

  app.get("/categories", async (req, res) =>
    res.json(await c("categories").find().toArray()),
  );
  app.post("/categories", auth("admin"), async (req, res) => {
    const { name, description, image } = req.body;
    if (!name) fail(400, "Name is required");
    await c("categories").insertOne({ name, description, image });
    res.json({ ok: true });
  });
  app.put("/categories/:id", auth("admin"), async (req, res) => {
    const { name, description, image } = req.body;
    if (!name) fail(400, "Name is required");
    await c("categories").updateOne(
      { _id: oid(req.params.id) },
      { $set: { name, description, image } },
    );
    res.json({ ok: true });
  });
  app.delete("/categories/:id", auth("admin"), async (req, res) => {
    await c("categories").deleteOne({ _id: oid(req.params.id) });
    res.json({ ok: true });
  });

  app.get("/payments", auth("admin", "manager", "customer"), async (req, res) =>
    res.json(
      await c("payments")
        .aggregate([
          { $match: scope(req.user) },
          { $sort: { createdAt: -1 } },
          {
            $lookup: {
              from: "bookings",
              localField: "bookingId",
              foreignField: "_id",
              as: "booking",
            },
          },
          { $unwind: { path: "$booking", preserveNullAndEmptyArrays: true } },
        ])
        .toArray(),
    ),
  );

  app.get("/stats", auth("admin", "manager", "customer"), async (req, res) => {
    const match = { $match: scope(req.user) };
    const run = (name, ...stages) =>
      c(name)
        .aggregate([match, ...stages])
        .toArray();
    const [statuses, monthly, popular, awaiting] = await Promise.all([
      run("bookings", { $group: { _id: "$status", count: { $sum: 1 } } }),
      run(
        "payments",
        { $match: { status: "Paid" } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
            total: { $sum: "$amount" },
          },
        },
        { $sort: { _id: 1 } },
      ),
      run(
        "bookings",
        { $group: { _id: "$packageName", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ),
      run(
        "bookings",
        { $match: { status: "Completed", paymentStatus: { $ne: "Paid" } } },
        { $count: "count" },
      ),
    ]);
    const n = (name, q = {}) =>
      c(name).countDocuments({ ...scope(req.user), ...q });
    const revenue = monthly.reduce((sum, m) => sum + m.total, 0);
    const role = req.user.role;
    const cards = {
      ...(role === "admin" && {
        Customers: await c("user").countDocuments({ role: "customer" }),
        Managers: await c("user").countDocuments({ role: "manager" }),
      }),
      ...(role !== "customer" && { Packages: await n("packages") }),
      Bookings: await n("bookings"),
      Pending: await n("bookings", { status: "Pending" }),
      Confirmed: await n("bookings", { status: "Confirmed" }),
      Completed: await n("bookings", { status: "Completed" }),
      [role === "customer" ? "Total paid (BDT)" : "Revenue (BDT)"]: revenue,
      "Successful transactions": await n("payments", { status: "Paid" }),
    };
    res.json({
      cards,
      statuses,
      monthly,
      popular,
      awaitingPayment: awaiting[0]?.count ?? 0,
    });
  });

  app.get(
    "/bookings/:id",
    auth("customer", "manager", "admin"),
    async (req, res) => {
      res.json(
        (await c("bookings").findOne({
          _id: oid(req.params.id),
          ...scope(req.user),
        })) ?? fail(404, "Not found"),
      );
    },
  );

  app.post("/payments/:id/refund", auth("admin"), async (req, res) => {
    const payment =
      (await c("payments").findOne({
        _id: oid(req.params.id),
        status: "Paid",
      })) ?? fail(400, "Not refundable");
    if (payment.method !== "Stripe")
      fail(400, "Refund this one from the SSLCommerz panel");
    await stripe.refunds.create({ payment_intent: payment.transactionId });
    await c("payments").updateOne(
      { _id: payment._id },
      { $set: { status: "Refunded" } },
    );
    await c("bookings").updateOne(
      { _id: payment.bookingId },
      { $set: { paymentStatus: "Refunded" } },
    );
    res.json({ ok: true });
  });

  app.get("/reviews", async (req, res) =>
    res.json(await c("reviews").find().sort({ _id: -1 }).limit(6).toArray()),
  );
  app.post("/bookings/:id/review", auth("customer"), async (req, res) => {
    const booking =
      (await c("bookings").findOne({
        _id: oid(req.params.id),
        customerId: req.user.id,
        status: "Completed",
      })) ?? fail(400, "Only completed events can be reviewed");
    const rating = Number(req.body.rating);
    const comment = String(req.body.comment ?? "")
      .trim()
      .slice(0, 500);
    if (!(rating >= 1 && rating <= 5) || !comment)
      fail(400, "Add a rating from 1 to 5 and a comment");
    await c("reviews").updateOne(
      { bookingId: booking._id },
      {
        $set: {
          packageId: booking.packageId,
          name: req.user.name,
          rating,
          comment,
        },
      },
      { upsert: true },
    );
    res.json({ ok: true });
  });

  app.get("/notifications", auth("customer"), async (req, res) =>
    res.json(
      await c("notifications")
        .find({ userId: req.user.id })
        .sort({ _id: -1 })
        .limit(10)
        .toArray(),
    ),
  );

  app.post(
    "/bookings/:id/report",
    auth("customer", "manager"),
    async (req, res) => {
      const issue = String(req.body.issue ?? "")
        .trim()
        .slice(0, 500);
      if (!issue) fail(400, "Describe the issue");
      const r = await c("bookings").updateOne(
        { _id: oid(req.params.id), ...scope(req.user) },
        { $set: { issue } },
      );
      if (!r.matchedCount) fail(404, "Not found");
      res.json({ ok: true });
    },
  );

  // Admin resolves a report or cancels a fraudulent unpaid booking
  app.patch("/bookings/:id/moderate", auth("admin"), async (req, res) => {
    const change = req.body.cancel
      ? { $set: { status: "Cancelled" } }
      : { $unset: { issue: "" } };
    const r = await c("bookings").updateOne(
      { _id: oid(req.params.id), paymentStatus: "Pending" },
      change,
    );
    if (!r.matchedCount) fail(400, "Paid bookings must be refunded first");
    res.json({ ok: true });
  });

  const hits = new Map(); // simple rate limit: 10 messages per minute per IP
  app.post("/assistant", async (req, res) => {
    const recent = (hits.get(req.ip) ?? []).filter(
      (t) => Date.now() - t < 60000,
    );
    if (recent.length >= 10) fail(429, "Please wait a minute");
    hits.set(req.ip, [...recent, Date.now()]);
    const message = String(req.body.message ?? "").slice(0, 1000);
    const list = await c("packages")
      .find(
        { hidden: { $ne: true } },
        { projection: { _id: 0, managerId: 0, image: 0 } },
      )
      .limit(40)
      .toArray();
    const system = `You are CaterPro Assistant. Recommend only from this data and never invent prices or availability: ${JSON.stringify(list)}. Booking: customer requests, manager accepts, payment is made in full after the event is Completed.`;
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || "gemini-3.5-flash-lite"}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": process.env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: message }] }],
        }),
      },
    );
    if (!r.ok) fail(502, "Assistant is unavailable");
    const data = await r.json();
    res.json({
      reply:
        data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") ||
        "No answer",
    });
  });
}
