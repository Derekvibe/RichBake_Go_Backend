import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env";
import { logger } from "../utils/logger";

let transporter: Transporter | null = null;

export function emailConfigured() {
  const config = env.email();
  return Boolean(config.host && config.user && config.pass && config.adminRecipients.length);
}

/**
 * Emails the admin. Does nothing when email is not configured, and never throws: an email that
 * cannot be sent must not undo or block the action that triggered it.
 */
async function sendAdminEmail(subject: string, text: string) {
  if (!emailConfigured()) return;
  const config = env.email();
  try {
    transporter ??= nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, auth: { user: config.user, pass: config.pass } });
    await transporter.sendMail({ from: config.from, to: config.adminRecipients, subject, text });
  } catch (error) {
    logger.warn({ err: error }, "Admin email could not be sent");
  }
}

/** Indirection so tests can replace email delivery. */
export const emailHooks = { sendAdminEmail };
