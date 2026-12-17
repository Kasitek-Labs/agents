export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export interface PasswordResetEmailInput {
  resetUrl: string;
  expiresInMinutes: number;
  displayName?: string | null;
}

export interface InvitationEmailInput {
  inviteUrl: string;
  expiresInDays: number;
  role: "admin" | "user";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildPasswordResetEmail(input: PasswordResetEmailInput): EmailContent {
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

export function buildInvitationEmail(input: InvitationEmailInput): EmailContent {
  const days = Math.max(1, Math.round(input.expiresInDays));
  const expiry = `${days} day${days === 1 ? "" : "s"}`;
  const roleLabel = input.role === "admin" ? "workspace admin" : "workspace member";
  const text = [
    "Hi,",
    "",
    `You've been invited to join KasiTek Agents as a ${roleLabel}.`,
    "",
    "Accept this invitation:",
    input.inviteUrl,
    "",
    `This invitation expires in ${expiry}. If you weren't expecting this, you can ignore this email.`,
  ].join("\n");
  const safeUrl = escapeHtml(input.inviteUrl);
  const html = [
    "<p>Hi,</p>",
    `<p>You've been invited to join KasiTek Agents as a ${roleLabel}.</p>`,
    `<p><a href="${safeUrl}">Accept invitation</a></p>`,
    `<p>This invitation expires in ${expiry}. If you weren't expecting this, you can ignore this email.</p>`,
  ].join("\n");
  return { subject: "You're invited to KasiTek Agents", text, html };
}
