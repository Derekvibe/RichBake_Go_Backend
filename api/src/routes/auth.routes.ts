import { Router } from "express";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { changePasswordSchema, loginSchema, logoutSchema, pushTokenSchema, refreshSchema, removePushTokenSchema } from "@richbake/shared";
import { User } from "../models";
import { authSelf } from "../middleware/auth.middleware";
import { issueSession, revokeAllSessions, revokeSession, rotateSession, verifyRefreshToken } from "../services/token.service";
import { envelope, normalizePhone, sendError, validateBody } from "../utils/http";

export const authRouter = Router();

const limiterOptions = { standardHeaders: true, legacyHeaders: false, message: { success: false, data: null, error: { code: "RATE_LIMITED", message: "Too many attempts. Please wait 15 minutes and try again." } } } as const;
const loginLimiter = rateLimit({ ...limiterOptions, windowMs: 15 * 60 * 1000, limit: 5 });
const refreshLimiter = rateLimit({ ...limiterOptions, windowMs: 15 * 60 * 1000, limit: 60 });

// Compared against when the phone is unknown so response time does not reveal registered numbers.
const DUMMY_HASH = bcrypt.hashSync("richbake-timing-equaliser", 10);

authRouter.post("/login", loginLimiter, validateBody(loginSchema), async (req, res) => {
  const user = await User.findOne({ phone: normalizePhone(req.body.phone) }).lean();
  const passwordMatches = await bcrypt.compare(req.body.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !passwordMatches || !user.isActive) {
    return sendError(res, 401, "INVALID_CREDENTIALS", "The phone number or password is wrong. Please check and try again.");
  }
  const tokens = await issueSession(user);
  res.json(envelope({ ...tokens, user: { id: user._id, role: user.role, name: user.name, mustChangePassword: user.mustChangePassword } }));
});

authRouter.post("/refresh", refreshLimiter, validateBody(refreshSchema), async (req, res) => {
  let decoded;
  try {
    decoded = verifyRefreshToken(req.body.refreshToken);
  } catch {
    return sendError(res, 401, "SESSION_EXPIRED", "Your sign-in has expired. Please sign in again.");
  }
  const tokens = await rotateSession(decoded, req.body.refreshToken);
  if (!tokens) return sendError(res, 401, "SESSION_EXPIRED", "Your sign-in has expired. Please sign in again.");
  res.json(envelope(tokens));
});

authRouter.post("/logout", authSelf, validateBody(logoutSchema), async (req, res) => {
  // Signing out ends only this device's session; tokens from before multi-session end them all.
  if (req.auth!.sessionId) await revokeSession(req.auth!.id, req.auth!.sessionId);
  else await revokeAllSessions(req.auth!.id);
  if (req.body.pushToken) await User.updateOne({ _id: req.auth!.id }, { $pull: { pushTokens: req.body.pushToken } });
  res.json(envelope({ loggedOut: true }));
});

authRouter.post("/change-password", authSelf, validateBody(changePasswordSchema), async (req, res) => {
  const user = await User.findById(req.auth!.id);
  if (!user || !(await bcrypt.compare(req.body.currentPassword, user.passwordHash))) {
    return sendError(res, 400, "INVALID_PASSWORD", "Your current password is wrong. Please check and try again.");
  }
  await User.updateOne({ _id: user._id }, { passwordHash: await bcrypt.hash(req.body.newPassword, 12), mustChangePassword: false });
  // A new password signs out every other device; this device continues with a fresh session.
  await revokeAllSessions(user._id.toString());
  res.json(envelope(await issueSession(user)));
});

authRouter.get("/me", authSelf, async (req, res) => {
  const user = await User.findById(req.auth!.id).select("-passwordHash -refreshTokenHash -refreshTokenSessionId -refreshTokenVersion -sessions -pushTokens").lean();
  if (!user) return sendError(res, 404, "USER_NOT_FOUND", "We couldn't find your account. Please sign in again.");
  res.json(envelope(user));
});

authRouter.post("/push-token", authSelf, validateBody(pushTokenSchema), async (req, res) => {
  // A device token belongs to whoever signed in on that device most recently.
  await User.updateMany({ _id: { $ne: req.auth!.id }, pushTokens: req.body.token }, { $pull: { pushTokens: req.body.token } });
  await User.updateOne({ _id: req.auth!.id }, { $addToSet: { pushTokens: req.body.token } });
  res.json(envelope({ registered: true }));
});

authRouter.delete("/push-token", authSelf, validateBody(removePushTokenSchema), async (req, res) => {
  await User.updateOne({ _id: req.auth!.id }, { $pull: { pushTokens: req.body.token } });
  res.json(envelope({ removed: true }));
});
