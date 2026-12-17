import { createTransport } from "nodemailer";

export interface PasswordResetEmailInput {
  to: string;
  resetUrl: string;
  expiresInMinutes: number;
  displayName?: string | null;
}

export interface PasswordResetMailer {
  sendPasswordReset(input: PasswordResetEmailInput): Promise<void>;
}

export interface PasswordResetEmailContent {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildPasswordResetEmail(input: PasswordResetEmailInput): PasswordResetEmailContent {
  const minutes = Math.max(1, Math.round(input.expiresInMinutes));
  const name = input.displayName?.trim();
  const greeting = name ? `Hi ${name},` : "Hi,";
  const expiry = `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const text = [
    greeting,
    "",
    "Use this link to set a new password for KasiTek Agents:",
    input.resetUrl,
    "",
    `The link expires in ${expiry} and can be used once.`,
    "If you did not request a password reset, you can ignore this email.",
  ].join("\n");
  const safeGreeting = escapeHtml(greeting);
  const safeUrl = escapeHtml(input.resetUrl);
  const html = [
    `<p>${safeGreeting}</p>`,
    "<p>Use this link to set a new password for KasiTek Agents:</p>",
    `<p><a href="${safeUrl}">Reset password</a></p>`,
    `<p>The link expires in ${expiry} and can be used once. If you did not request a password reset, you can ignore this email.</p>`,
  ].join("\n");
  return { subject: "Reset your KasiTek Agents password", text, html };
}

export function createSmtpPasswordResetMailer(options: {
  smtpUrl: string;
  from?: string;
}): PasswordResetMailer {
  const transport = createTransport(options.smtpUrl);
  const from = options.from?.trim() || "KasiTek Agents <no-reply@kasitek.local>";
  return {
    async sendPasswordReset(input: PasswordResetEmailInput): Promise<void> {
      const content = buildPasswordResetEmail(input);
      await transport.sendMail({
        from,
        to: input.to,
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
    },
  };
}
