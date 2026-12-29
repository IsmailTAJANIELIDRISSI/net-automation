"use strict";

/**
 * Shared email-notification helper (nodemailer + config.email).
 * Sends to EMAIL_TO with EMAIL_CC in copy. No-op (returns false) when email is
 * disabled or not configured, so callers can `await` it without guarding.
 */

const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const config = require("../config/config");
const { createLogger } = require("./logger");

const log = createLogger("Mailer");

/**
 * @param {object}   opts
 * @param {string}   opts.subject      — email subject
 * @param {string}   opts.text         — plain-text body
 * @param {Array<{path:string,filename?:string}>} [opts.attachments] — files to attach
 *        (entries whose path does not exist are dropped)
 * @param {string}   [opts.to]         — recipients overriding EMAIL_TO (e.g. the
 *        F5 alert addresses: a fixed list whatever EMAIL_TO says)
 * @param {string}   [opts.cc]         — copy overriding EMAIL_CC ("" = no copy)
 * @returns {Promise<boolean>} true if sent
 */
async function sendNotification({ subject, text, attachments = [], to, cc }) {
  const { email } = config;
  const dest = to || email.to;
  if (!email.enabled || !email.user || !dest) {
    log.warn(
      `Email skipped (EMAIL_ENABLED/USER/TO not configured) — subject: "${subject}"`,
    );
    return false;
  }
  const copy = cc !== undefined ? cc : email.cc;

  const validAttachments = (attachments || [])
    .filter((a) => a && a.path && fs.existsSync(a.path))
    // Always set a clean filename = the file's basename. Otherwise nodemailer
    // derives it by splitting the path on "/", which on a Windows path (no "/")
    // keeps the whole path and sanitizes ":"/"\" to "_" → "C__Users_…_DS_1ER_….pdf".
    .map((a) => ({ ...a, filename: a.filename || path.basename(a.path) }));

  try {
    const transporter = nodemailer.createTransport({
      host: email.host,
      port: email.port,
      secure: email.port === 465,
      auth: { user: email.user, pass: email.pass },
    });

    await transporter.sendMail({
      from: email.from || email.user,
      to: dest,
      cc: copy || undefined,
      subject,
      text,
      attachments: validAttachments,
    });

    log.info(
      `Email sent: "${subject}"${validAttachments.length ? ` (+${validAttachments.length} attachment${validAttachments.length > 1 ? "s" : ""})` : ""}`,
    );
    return true;
  } catch (err) {
    log.error(`Email send failed for "${subject}": ${err.message}`);
    return false;
  }
}

module.exports = { sendNotification };
