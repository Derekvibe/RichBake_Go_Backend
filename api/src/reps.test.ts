import { beforeAll, beforeEach, afterAll, describe, expect, test, jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { app } from "./app";
import { Counter, Order, RepStock, User } from "./models";
import { pushHooks } from "./services/push.service";
import { seedBase } from "./test-support";

describe("rep deletion and order notes", () => {
  let replset: MongoMemoryReplSet;
  let context: Awaited<ReturnType<typeof seedBase>>;

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replset.getUri("richbake-reps-test"));
    process.env.JWT_ACCESS_SECRET = "test-access-secret";
    process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
  });
  beforeEach(async () => { context = await seedBase(); pushHooks.sendPush = jest.fn(async () => undefined); });
  afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

  const admin = (method: "post" | "delete", path: string) => request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${context.adminToken}`);

  test("a rep without records can be deleted", async () => {
    // seedBase creates R001 directly, so move the rep-code sequence past it.
    await Counter.create({ key: "repCode", sequence: 1 });
    const created = await admin("post", "/users").send({ name: "New Rep", phone: "08077777777" }).expect(201);
    await admin("delete", `/users/${created.body.data.user.id}`).expect(200);
    expect(await User.exists({ _id: created.body.data.user.id })).toBeNull();
  });

  test("a rep with customers or sales cannot be deleted and stays intact", async () => {
    const response = await admin("delete", `/users/${context.rep._id}`).expect(409);
    expect(response.body.error.code).toBe("REP_HAS_HISTORY");
    expect(await User.exists({ _id: context.rep._id })).not.toBeNull();
  });

  test("admins cannot be deleted through the rep endpoint", async () => {
    await admin("delete", `/users/${context.admin._id}`).expect(404);
  });

  test("reps cannot delete reps", async () => {
    await request(app).delete(`/api/v1/users/${context.rep._id}`).set("Authorization", `Bearer ${context.repToken}`).expect(403);
  });

  test("an order note is stored and returned on the receipt", async () => {
    await RepStock.create({ repId: context.rep._id, productId: context.product._id, quantity: 5 });
    const created = await request(app).post("/api/v1/orders").set("Authorization", `Bearer ${context.repToken}`).send({
      clientId: "00000000-0000-4000-8000-000000000901",
      customerId: context.customer._id.toString(),
      items: [{ productId: context.product._id.toString(), quantity: 1 }],
      note: "Deliver to the back gate",
    }).expect(201);
    expect(created.body.data.note).toBe("Deliver to the back gate");
    expect((await Order.findById(created.body.data.id).lean())?.note).toBe("Deliver to the back gate");
    const receipt = await request(app).get(`/api/v1/orders/${created.body.data.id}/receipt`).set("Authorization", `Bearer ${context.adminToken}`).expect(200);
    expect(receipt.body.data.note).toBe("Deliver to the back gate");
  });
});
