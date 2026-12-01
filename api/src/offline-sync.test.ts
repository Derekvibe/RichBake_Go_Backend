import { beforeAll, beforeEach, afterAll, describe, expect, test } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { app } from "./app";
import jwt from "jsonwebtoken";
import { Customer, Order, Product, RepStock, StockMovement, User } from "./models";
import { seedBase } from "./test-support";

/** Contracts the mobile app's offline outbox relies on when it replays queued actions. */
describe("offline sync", () => {
  let replset: MongoMemoryReplSet;
  let context: Awaited<ReturnType<typeof seedBase>>;
  beforeAll(async () => { replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(replset.getUri("richbake-offline-test")); process.env.JWT_ACCESS_SECRET = "test-access-secret"; process.env.JWT_REFRESH_SECRET = "test-refresh-secret"; });
  beforeEach(async () => { context = await seedBase(); });
  afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

  const asAdmin = (method: "post", url: string) => request(app)[method](url).set("Authorization", `Bearer ${context.adminToken}`);
  const asRep = (method: "post", url: string) => request(app)[method](url).set("Authorization", `Bearer ${context.repToken}`);

  test("an order can reference a customer created offline by its clientId", async () => {
    await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 10 });
    const customerClientId = "00000000-0000-4000-8000-000000000a01";
    await asRep("post", "/api/v1/customers").send({ clientId: customerClientId, name: "New Shop", phone: "08044444444", address: "Market road" }).expect(201);
    const response = await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a02", customerClientId, items: [{ productId: context.product._id.toString(), quantity: 2 }] }).expect(201);
    const customer = await Customer.findOne({ clientId: customerClientId }).lean();
    expect(String(response.body.data.customerId)).toBe(String(customer?._id));
    expect(customer?.orderCount).toBe(1);
  });

  test("an order needs exactly one of customerId and customerClientId", async () => {
    const items = [{ productId: context.product._id.toString(), quantity: 1 }];
    await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a03", items }).expect(400);
    await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a04", customerId: context.customer._id.toString(), customerClientId: "00000000-0000-4000-8000-000000000a05", items }).expect(400);
  });

  test("an unknown offline customer is reported, not created", async () => {
    await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 10 });
    await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a06", customerClientId: "00000000-0000-4000-8000-000000000a07", items: [{ productId: context.product._id.toString(), quantity: 1 }] }).expect(404);
  });

  test("orders taken up to 7 days ago keep their time; a slightly fast phone clock is clamped to now", async () => {
    await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 10 });
    const items = [{ productId: context.product._id.toString(), quantity: 1 }];
    const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const first = await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a08", customerId: context.customer._id.toString(), items, placedAt: old }).expect(201);
    expect(first.body.data.placedAt).toBe(old);
    const ahead = await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a09", customerId: context.customer._id.toString(), items, placedAt: new Date(Date.now() + 5 * 60_000).toISOString() }).expect(201);
    expect(new Date(ahead.body.data.placedAt).getTime()).toBeLessThanOrEqual(Date.now());
    const tooOld = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await asRep("post", "/api/v1/orders").send({ clientId: "00000000-0000-4000-8000-000000000a10", customerId: context.customer._id.toString(), items, placedAt: tooOld }).expect(422);
    expect(await Order.countDocuments()).toBe(2);
  });

  test("a stock move sent twice with the same clientId is applied once", async () => {
    const body = { clientId: "00000000-0000-4000-8000-000000000b01", repId: context.rep._id.toString(), items: [{ productId: context.product._id.toString(), quantity: 5 }] };
    await asAdmin("post", "/api/v1/stock/issue").send(body).expect(200);
    const again = await asAdmin("post", "/api/v1/stock/issue").send(body).expect(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect((await Product.findById(context.product._id).lean())?.warehouseStock).toBe(95);
    expect((await RepStock.findOne({ repId: context.rep._id }).lean())?.quantity).toBe(5);
    expect(await StockMovement.countDocuments({ type: "ISSUE_TO_REP" })).toBe(1);
  });

  test("restock, return and adjust are idempotent too", async () => {
    const productId = context.product._id.toString();
    const repId = context.rep._id.toString();
    await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 10 });
    for (let attempt = 0; attempt < 2; attempt++) {
      await asAdmin("post", "/api/v1/stock/restock").send({ clientId: "00000000-0000-4000-8000-000000000b02", productId, quantity: 7 }).expect(200);
      await asAdmin("post", "/api/v1/stock/return").send({ clientId: "00000000-0000-4000-8000-000000000b03", repId, productId, quantity: 3 }).expect(200);
      await asAdmin("post", "/api/v1/stock/adjust").send({ clientId: "00000000-0000-4000-8000-000000000b04", productId, quantity: -2, reason: "Damaged" }).expect(200);
    }
    expect((await Product.findById(context.product._id).lean())?.warehouseStock).toBe(100 + 7 + 3 - 2);
    expect((await RepStock.findOne({ repId: context.rep._id }).lean())?.quantity).toBe(7);
  });

  test("a clientId cannot be reused for a different stock action", async () => {
    const clientId = "00000000-0000-4000-8000-000000000b05";
    await asAdmin("post", "/api/v1/stock/restock").send({ clientId, productId: context.product._id.toString(), quantity: 1 }).expect(200);
    await asAdmin("post", "/api/v1/stock/adjust").send({ clientId, productId: context.product._id.toString(), quantity: 1, reason: "Count" }).expect(409);
  });

  test("a product created offline is created once", async () => {
    const body = { clientId: "00000000-0000-4000-8000-000000000c01", name: "Coconut Bread", unitPrice: 120000 };
    const first = await asAdmin("post", "/api/v1/products").send(body).expect(201);
    const again = await asAdmin("post", "/api/v1/products").send(body).expect(200);
    expect(again.body.data.id ?? again.body.data._id).toBe(first.body.data.id ?? first.body.data._id);
    expect(await Product.countDocuments({ name: "Coconut Bread" })).toBe(1);
  });

  test("a sign-in lasts 7 days from login and refreshing does not extend it", async () => {
    const login = await request(app).post("/api/v1/auth/login").send({ phone: "08022222222", password: "Password123" }).expect(200);
    const firstExp = (jwt.decode(login.body.data.refreshToken) as { exp: number }).exp;
    const sevenDays = 7 * 24 * 60 * 60;
    expect(Math.abs(firstExp - (Date.now() / 1000 + sevenDays))).toBeLessThan(60);
    expect(new Date(login.body.data.sessionExpiresAt).getTime()).toBe(firstExp * 1000);
    const refreshed = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: login.body.data.refreshToken }).expect(200);
    expect((jwt.decode(refreshed.body.data.refreshToken) as { exp: number }).exp).toBe(firstExp);
    expect(refreshed.body.data.sessionExpiresAt).toBe(login.body.data.sessionExpiresAt);
  });

  test("an expired sign-in must sign in again, with a plain message", async () => {
    const login = await request(app).post("/api/v1/auth/login").send({ phone: "08022222222", password: "Password123" }).expect(200);
    await User.updateOne({ _id: context.rep._id }, { $set: { "sessions.$[].expiresAt": new Date(Date.now() - 1000) } });
    const response = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: login.body.data.refreshToken }).expect(401);
    expect(response.body.error).toMatchObject({ code: "SESSION_EXPIRED", message: "Your sign-in has expired. Please sign in again." });
  });
});
