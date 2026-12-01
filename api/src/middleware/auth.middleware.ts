import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { User } from "../models";
import { sendError } from "../utils/http";

export type Role = "admin" | "rep";
/** `sessionId` is absent only for access tokens issued before multi-session support. */
export type AuthUser = { id: string; role: Role; name: string; sessionId?: string };

declare global {
  namespace Express {
    interface Request { auth?: AuthUser }
  }
}

async function authenticate(req: Request, res: Response, next: NextFunction, allowPendingPasswordChange: boolean) {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  if (!token) return sendError(res, 401, "UNAUTHENTICATED", "Please sign in to continue.");
  let payload: { id?: unknown; sid?: unknown };
  try {
    payload = jwt.verify(token, env.jwtAccessSecret(), { algorithms: ["HS256"] }) as { id?: unknown; sid?: unknown };
  } catch {
    return sendError(res, 401, "INVALID_TOKEN", "Your sign-in has expired. Please sign in again.");
  }
  if (typeof payload.id !== "string") return sendError(res, 401, "INVALID_TOKEN", "Your sign-in has expired. Please sign in again.");
  const user = await User.findById(payload.id).select("_id role name isActive mustChangePassword sessions.sessionId refreshTokenSessionId").lean();
  if (!user || !user.isActive) return sendError(res, 403, "ACCOUNT_INACTIVE", "This account has been switched off. Please contact the business owner.");
  const sessionId = typeof payload.sid === "string" ? payload.sid : undefined;
  // A token from a signed-out or revoked session stops working immediately, not when it expires.
  if (sessionId && !user.sessions?.some((session) => session.sessionId === sessionId) && user.refreshTokenSessionId !== sessionId) {
    return sendError(res, 401, "INVALID_TOKEN", "Your sign-in has expired. Please sign in again.");
  }
  if (user.mustChangePassword && !allowPendingPasswordChange) {
    return sendError(res, 403, "PASSWORD_CHANGE_REQUIRED", "Please change your password to continue.");
  }
  // Role and name come from the database so a stale token can never carry outdated privileges.
  req.auth = { id: user._id.toString(), role: user.role as Role, name: user.name, sessionId };
  next();
}

/** Requires a valid access token for an active user who has completed any required password change. */
export function auth(req: Request, res: Response, next: NextFunction) {
  return authenticate(req, res, next, false);
}

/** Like `auth`, but also admits users who still have to change their temporary password. */
export function authSelf(req: Request, res: Response, next: NextFunction) {
  return authenticate(req, res, next, true);
}

export function requireRole(role: Role) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.auth?.role !== role) return sendError(res, 403, "FORBIDDEN", "You don't have permission to do this.");
    next();
  };
}
