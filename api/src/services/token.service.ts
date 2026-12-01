import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { User } from "../models";
import type { Role } from "../middleware/auth.middleware";

const ACCESS_TTL = "15m";
/**
 * A sign-in lasts at most 7 days from the moment the user signs in. Refreshing does not extend it,
 * so after 7 days every device must sign in again (unless the user logged out earlier).
 */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Oldest sessions beyond this are dropped, so a user cannot accumulate unlimited devices. */
export const MAX_SESSIONS = 5;

export type RefreshPayload = { id: string; role: Role; name: string; sessionId: string; exp?: number };
type SessionUser = { _id: { toString(): string }; role: string; name: string };

/** Refresh tokens are long random JWTs, so a fast hash is sufficient and allows atomic lookups. */
const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** Signs a token pair whose refresh token expires exactly when the session does. */
function signPair(user: SessionUser, sessionId: string, sessionExpiresAt: Date) {
  const payload = { id: user._id.toString(), role: user.role as Role, name: user.name };
  // A unique jwtid keeps tokens distinct even when one session rotates twice within a second.
  const accessToken = jwt.sign({ ...payload, sid: sessionId }, env.jwtAccessSecret(), { expiresIn: ACCESS_TTL, algorithm: "HS256", jwtid: crypto.randomUUID() });
  const refreshToken = jwt.sign({ ...payload, sessionId, exp: Math.floor(sessionExpiresAt.getTime() / 1000) }, env.jwtRefreshSecret(), { algorithm: "HS256", jwtid: crypto.randomUUID() });
  // Sent to the apps so they can sign the user out on time even while offline.
  return { accessToken, refreshToken, sessionExpiresAt: sessionExpiresAt.toISOString() };
}

async function addSession(userId: string, sessionId: string, refreshToken: string, expiresAt: Date) {
  const now = new Date();
  await User.updateOne({ _id: userId }, { $pull: { sessions: { expiresAt: { $lte: now } } } });
  await User.updateOne({ _id: userId }, {
    $push: {
      sessions: {
        $each: [{ sessionId, tokenHash: hashToken(refreshToken), createdAt: now, lastUsedAt: now, expiresAt }],
        $slice: -MAX_SESSIONS,
      },
    },
  });
}

/**
 * Starts a new session (one per device or browser) and returns its token pair. Other sessions of
 * the same user are left untouched, so an admin can be signed in on the app and the web at once.
 */
export async function issueSession(user: SessionUser) {
  const sessionId = crypto.randomUUID();
  // Whole seconds, so the stored date matches the token expiry exactly.
  const expiresAt = new Date(Math.floor((Date.now() + SESSION_TTL_MS) / 1000) * 1000);
  const tokens = signPair(user, sessionId, expiresAt);
  await addSession(user._id.toString(), sessionId, tokens.refreshToken, expiresAt);
  return tokens;
}

export function verifyRefreshToken(token: string) {
  return jwt.verify(token, env.jwtRefreshSecret(), { algorithms: ["HS256"] }) as RefreshPayload;
}

/**
 * Exchanges a refresh token for a new pair, rotating it in place. Only the latest token of a
 * session is valid: presenting an older one (possible theft) revokes that session. Returns null
 * when the token cannot be used.
 */
export async function rotateSession(decoded: RefreshPayload, presentedToken: string) {
  const user = await User.findById(decoded.id).select("_id role name isActive refreshTokenHash refreshTokenSessionId");
  if (!user || !user.isActive || typeof decoded.sessionId !== "string") return null;
  const userId = user._id.toString();
  const now = new Date();
  // The new refresh token keeps the original end of the session; it is never pushed back.
  const sessionExpiresAt = new Date(Math.min((decoded.exp ?? 0) * 1000, now.getTime() + SESSION_TTL_MS));
  if (sessionExpiresAt <= now) return null;
  const tokens = signPair(user, decoded.sessionId, sessionExpiresAt);

  const rotated = await User.updateOne(
    { _id: userId, sessions: { $elemMatch: { sessionId: decoded.sessionId, tokenHash: hashToken(presentedToken), expiresAt: { $gt: now } } } },
    { $set: { "sessions.$.tokenHash": hashToken(tokens.refreshToken), "sessions.$.lastUsedAt": now } },
  );
  if (rotated.modifiedCount === 1) return tokens;

  // Sessions created before multi-session support were stored on the user document itself.
  if (user.refreshTokenSessionId === decoded.sessionId && user.refreshTokenHash) {
    const legacyValid = await bcrypt.compare(presentedToken, user.refreshTokenHash);
    const claimed = await User.updateOne({ _id: userId, refreshTokenSessionId: decoded.sessionId }, { $unset: { refreshTokenHash: 1, refreshTokenSessionId: 1 } });
    if (legacyValid && claimed.modifiedCount === 1) {
      await addSession(userId, decoded.sessionId, tokens.refreshToken, sessionExpiresAt);
      return tokens;
    }
    return null;
  }

  // A signed token for a live session that no longer matches was already rotated: treat as reuse.
  await revokeSession(userId, decoded.sessionId);
  return null;
}

/** Ends one session (one device). */
export async function revokeSession(userId: string, sessionId: string) {
  await User.updateOne({ _id: userId }, { $pull: { sessions: { sessionId } } });
  await User.updateOne({ _id: userId, refreshTokenSessionId: sessionId }, { $unset: { refreshTokenHash: 1, refreshTokenSessionId: 1 } });
}

/** Ends every session of the user, e.g. after deactivation or a password reset. */
export async function revokeAllSessions(userId: string) {
  await User.updateOne({ _id: userId }, { $set: { sessions: [] }, $unset: { refreshTokenHash: 1, refreshTokenSessionId: 1 } });
}

const ALPHABET_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz";
const ALPHABET_DIGITS = "23456789";

/** 10-character temporary password with at least one letter and one digit, from a CSPRNG. */
export function generateTemporaryPassword() {
  const alphabet = ALPHABET_LETTERS + ALPHABET_DIGITS;
  const chars = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]);
  chars.push(ALPHABET_LETTERS[crypto.randomInt(ALPHABET_LETTERS.length)], ALPHABET_DIGITS[crypto.randomInt(ALPHABET_DIGITS.length)]);
  for (let index = chars.length - 1; index > 0; index--) {
    const swap = crypto.randomInt(index + 1);
    [chars[index], chars[swap]] = [chars[swap], chars[index]];
  }
  return chars.join("");
}
