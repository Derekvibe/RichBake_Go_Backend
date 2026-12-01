import { beforeAll, beforeEach, afterAll, describe, expect, test } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { app } from "./app";
import { User } from "./models";
import { issueSession, MAX_SESSIONS } from "./services/token.service";
import { seedBase } from "./test-support";

describe("multi-session authentication", () => {
  let replset: MongoMemoryReplSet;
  let context: Awaited<ReturnType<typeof seedBase>>;

  beforeAll(async () => {
    replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replset.getUri("richbake-sessions-test"));
    process.env.JWT_ACCESS_SECRET = "test-access-secret";
    process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
  });
  beforeEach(async () => { context = await seedBase(); });
  afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

  // The login route allows 5 attempts per 15 minutes, so most tests start sessions directly.
  const login = () => issueSession(context.admin);
  const refresh = (refreshToken: string) => request(app).post("/api/v1/auth/refresh").send({ refreshToken });
  const me = (accessToken: string) => request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${accessToken}`);

  test("the same admin stays signed in on two devices and each refreshes independently", async () => {
    const phone = await login();
    const web = await login();
    const phoneNext = (await refresh(phone.refreshToken).expect(200)).body.data;
    const webNext = (await refresh(web.refreshToken).expect(200)).body.data;
    await refresh(phoneNext.refreshToken).expect(200);
    await refresh(webNext.refreshToken).expect(200);
    const stored = await User.findById(context.admin._id).lean();
    expect(stored?.sessions).toHaveLength(2);
    expect(JSON.stringify(stored?.sessions)).not.toContain(webNext.refreshToken);
  });

  test("reusing an old refresh token revokes only that session", async () => {
    const phone = await login();
    const web = await login();
    await refresh(phone.refreshToken).expect(200);
    await refresh(phone.refreshToken).expect(401);
    const phoneAfterReuse = await User.findById(context.admin._id).lean();
    expect(phoneAfterReuse?.sessions).toHaveLength(1);
    await me(web.accessToken).expect(200);
    await refresh(web.refreshToken).expect(200);
  });

  test("logout ends only the current device and its access token stops working at once", async () => {
    const phone = await login();
    const web = await login();
    await request(app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${web.accessToken}`).send({}).expect(200);
    await me(web.accessToken).expect(401);
    await refresh(web.refreshToken).expect(401);
    await me(phone.accessToken).expect(200);
    await refresh(phone.refreshToken).expect(200);
  });

  test("sessions are capped and the oldest is dropped", async () => {
    const first = await login();
    for (let index = 0; index < MAX_SESSIONS; index++) await login();
    await refresh(first.refreshToken).expect(401);
    expect((await User.findById(context.admin._id).lean())?.sessions).toHaveLength(MAX_SESSIONS);
  });

  test("changing the password signs out other devices", async () => {
    const phone = await login();
    const web = await login();
    const changed = await request(app).post("/api/v1/auth/change-password").set("Authorization", `Bearer ${web.accessToken}`)
      .send({ currentPassword: "Password123", newPassword: "NewPassword456" }).expect(200);
    await me(phone.accessToken).expect(401);
    await refresh(phone.refreshToken).expect(401);
    await me(changed.body.data.accessToken).expect(200);
  });

  test("deactivating or resetting a rep ends all of the rep's sessions", async () => {
    const a = await issueSession(context.rep);
    const b = await issueSession(context.rep);
    await request(app).post(`/api/v1/users/${context.rep._id}/reset-password`).set("Authorization", `Bearer ${context.adminToken}`).send({ temporaryPassword: "Temporary123" }).expect(200);
    await refresh(a.refreshToken).expect(401);
    await refresh(b.refreshToken).expect(401);
  });

  test("a session stored in the old single-session format still refreshes and is migrated", async () => {
    const sessionId = "legacy-session";
    const legacyToken = jwt.sign({ id: context.admin._id.toString(), role: "admin", name: "Admin", sessionId }, "test-refresh-secret", { expiresIn: "30d" });
    await User.updateOne({ _id: context.admin._id }, { refreshTokenHash: await bcrypt.hash(legacyToken, 10), refreshTokenSessionId: sessionId });
    const next = (await refresh(legacyToken).expect(200)).body.data;
    const stored = await User.findById(context.admin._id).lean();
    expect(stored?.refreshTokenSessionId).toBeUndefined();
    expect(stored?.sessions.map((session) => session.sessionId)).toEqual([sessionId]);
    await refresh(next.refreshToken).expect(200);
    await refresh(legacyToken).expect(401);
  });

  test("login over HTTP starts a session and the profile never exposes session data", async () => {
    const session = (await request(app).post("/api/v1/auth/login").send({ phone: context.admin.phone, password: "Password123" }).expect(200)).body.data;
    const body = (await me(session.accessToken).expect(200)).body.data;
    expect(body.sessions).toBeUndefined();
    expect(body.passwordHash).toBeUndefined();
  });
});
