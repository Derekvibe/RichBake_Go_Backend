import { beforeAll, beforeEach, afterAll, describe, expect, test, jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { app } from "./app";
import { Product, RepStock, StockMovement, StockRequest, User } from "./models";
import { emailHooks } from "./services/email.service";
import { pushHooks } from "./services/push.service";
import { seedBase } from "./test-support";

describe("stock visibility and stock requests", () => {
  let replset: MongoMemoryReplSet;
  let context: Awaited<ReturnType<typeof seedBase>>;
  const push = () => pushHooks.sendPush as jest.MockedFunction<typeof pushHooks.sendPush>;
  const email = () => emailHooks.sendAdminEmail as jest.MockedFunction<typeof emailHooks.sendAdminEmail>;

  beforeAll(async () => { replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(replset.getUri("richbake-stock-requests-test")); process.env.JWT_ACCESS_SECRET = "test-access-secret"; process.env.JWT_REFRESH_SECRET = "test-refresh-secret"; });
  beforeEach(async () => {
    context = await seedBase();
    await StockRequest.deleteMany({});
    pushHooks.sendPush = jest.fn(async () => undefined);
    emailHooks.sendAdminEmail = jest.fn(async () => undefined);
  });
  afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

  const asRep = (method: "get" | "post", url: string, token = context.repToken) => request(app)[method](url).set("Authorization", `Bearer ${token}`);
  const asAdmin = (method: "get" | "post", url: string) => request(app)[method](url).set("Authorization", `Bearer ${context.adminToken}`);
  const productId = () => context.product._id.toString();

  async function secondRep() {
    const rep = await User.create({ role: "rep", name: "Other Rep", phone: "08055555555", repCode: "R002", passwordHash: await bcrypt.hash("Password123", 4), mustChangePassword: false });
    const token = jwt.sign({ id: rep._id.toString(), role: "rep", name: rep.name }, "test-access-secret", { expiresIn: "15m" });
    return { rep, token };
  }

  describe("what reps can see", () => {
    test("reps get a warehouse status, never the warehouse number, plus their own exact count", async () => {
      await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 7 });
      const list = await asRep("get", "/api/v1/products").expect(200);
      expect(list.body.data[0]).toMatchObject({ availability: "in_stock", myStock: 7 });
      expect(list.body.data[0]).not.toHaveProperty("warehouseStock");
      const detail = await asRep("get", `/api/v1/products/${productId()}`).expect(200);
      expect(detail.body.data).toMatchObject({ availability: "in_stock", myStock: 7 });
      expect(detail.body.data).not.toHaveProperty("warehouseStock");
    });

    test("status is low at or below the alert level and out at zero", async () => {
      await Product.updateOne({ _id: context.product._id }, { warehouseStock: 10 });
      expect((await asRep("get", "/api/v1/products").expect(200)).body.data[0].availability).toBe("low");
      await Product.updateOne({ _id: context.product._id }, { warehouseStock: 0 });
      expect((await asRep("get", "/api/v1/products").expect(200)).body.data[0].availability).toBe("out");
    });

    test("only the admin sees where all stock is", async () => {
      const other = await secondRep();
      await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 7 });
      await RepStock.create({ repId: other.rep._id, productId: context.product._id, quantity: 3 });
      await asRep("get", "/api/v1/stock/overview").expect(403);
      const overview = await asAdmin("get", "/api/v1/stock/overview").expect(200);
      expect(overview.body.data.reps.map((rep: { repCode: string }) => rep.repCode)).toEqual(["R002", "R001"]);
      expect(overview.body.data.items[0]).toMatchObject({ name: "Sweet Bread", warehouse: 100, withReps: 10, total: 110, byRep: { [context.rep._id.toString()]: 7, [other.rep._id.toString()]: 3 } });
    });
  });

  describe("requests", () => {
    const ask = (clientId: string, quantity = 20, token?: string) =>
      asRep("post", "/api/v1/stock-requests", token).send({ clientId, items: [{ productId: productId(), quantity }], note: "For Saturday market" });

    test("a request notifies the admin in the app and by email, once even if sent twice", async () => {
      const created = await ask("00000000-0000-4000-8000-000000000e01").expect(201);
      expect(created.body.data).toMatchObject({ status: "PENDING", note: "For Saturday market", items: [{ name: "Sweet Bread", quantity: 20 }], rep: { repCode: "R001" } });
      await ask("00000000-0000-4000-8000-000000000e01").expect(200);
      expect(await StockRequest.countDocuments()).toBe(1);
      const alerts = push().mock.calls.filter((call) => call[1].type === "STOCK_REQUEST");
      expect(alerts).toHaveLength(1);
      expect(alerts[0][0].map(String)).toEqual([context.admin._id.toString()]);
      expect(alerts[0][1].body).toBe("Test Rep (R001) is asking for 20 Sweet Bread");
      expect(email()).toHaveBeenCalledTimes(1);
      expect(email().mock.calls[0][0]).toBe("Stock request from Test Rep (R001)");
    });

    test("switched-off products cannot be requested", async () => {
      await Product.updateOne({ _id: context.product._id }, { isActive: false });
      const response = await ask("00000000-0000-4000-8000-000000000e02").expect(422);
      expect(response.body.error.message).toBe("Sweet Bread is no longer being sold. Please remove it from your request.");
    });

    test("issuing a request moves the stock, records it and tells the rep", async () => {
      const created = await ask("00000000-0000-4000-8000-000000000e03").expect(201);
      const issued = await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/fulfil`).send({}).expect(200);
      expect(issued.body.data).toMatchObject({ status: "FULFILLED", items: [{ quantity: 20, issuedQuantity: 20 }] });
      expect((await Product.findById(context.product._id).lean())?.warehouseStock).toBe(80);
      expect((await RepStock.findOne({ repId: context.rep._id }).lean())?.quantity).toBe(20);
      expect(await StockMovement.countDocuments({ type: "ISSUE_TO_REP" })).toBe(1);
      const update = push().mock.calls.find((call) => call[1].type === "STOCK_REQUEST_UPDATE");
      expect(update?.[1]).toMatchObject({ title: "Stock request approved", body: "You've been given 20 Sweet Bread" });
      // A second tap does not issue twice.
      await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/fulfil`).send({}).expect(409);
      expect((await Product.findById(context.product._id).lean())?.warehouseStock).toBe(80);
    });

    test("the admin can issue a different quantity", async () => {
      const created = await ask("00000000-0000-4000-8000-000000000e04").expect(201);
      const issued = await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/fulfil`).send({ items: [{ productId: productId(), quantity: 12 }] }).expect(200);
      expect(issued.body.data.items[0]).toMatchObject({ quantity: 20, issuedQuantity: 12 });
      expect((await RepStock.findOne({ repId: context.rep._id }).lean())?.quantity).toBe(12);
    });

    test("if the warehouse is short, nothing moves and the request stays open", async () => {
      const created = await ask("00000000-0000-4000-8000-000000000e05", 500).expect(201);
      const response = await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/fulfil`).send({}).expect(422);
      expect(response.body.error.message).toBe("There isn't enough stock in the warehouse. Restock the warehouse first or issue fewer units.");
      expect((await StockRequest.findById(created.body.data.id).lean())?.status).toBe("PENDING");
      expect((await Product.findById(context.product._id).lean())?.warehouseStock).toBe(100);
    });

    test("declining needs a reason and tells the rep", async () => {
      const created = await ask("00000000-0000-4000-8000-000000000e06").expect(201);
      await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/decline`).send({ reason: "" }).expect(400);
      const declined = await asAdmin("post", `/api/v1/stock-requests/${created.body.data.id}/decline`).send({ reason: "Bakery closed today" }).expect(200);
      expect(declined.body.data).toMatchObject({ status: "DECLINED", responseNote: "Bakery closed today" });
      expect(push().mock.calls.find((call) => call[1].type === "STOCK_REQUEST_UPDATE")?.[1]).toMatchObject({ title: "Stock request declined", body: "Reason: Bakery closed today" });
    });

    test("reps see and withdraw only their own requests", async () => {
      const other = await secondRep();
      const mine = await ask("00000000-0000-4000-8000-000000000e07").expect(201);
      await ask("00000000-0000-4000-8000-000000000e08", 5, other.token).expect(201);
      const list = await asRep("get", "/api/v1/stock-requests").expect(200);
      expect(list.body.data).toHaveLength(1);
      await asRep("post", `/api/v1/stock-requests/${mine.body.data.id}/withdraw`, other.token).expect(404);
      await asRep("post", `/api/v1/stock-requests/${mine.body.data.id}/withdraw`).expect(200);
      const pending = await asAdmin("get", "/api/v1/stock-requests/pending-count").expect(200);
      expect(pending.body.data.count).toBe(1);
    });
  });
});
