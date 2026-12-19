import { createTransport } from "nodemailer";

export const DEFAULT_MAIL_FROM = "KasiTek Agents <no-reply@kasitek.local>";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export function createSmtpMailer(options: { smtpUrl: string; from?: string }): Mailer {
  const transport = createTransport(options.smtpUrl);
  const from = options.from?.trim() || DEFAULT_MAIL_FROM;
  return {
    async send(message: MailMessage): Promise<void> {
      await transport.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    },
  };
}

export function createResendMailer(options: {
  apiKey: string;
  from?: string;
  fetchImpl?: typeof fetch;
}): Mailer {
  const from = options.from?.trim() || DEFAULT_MAIL_FROM;
  const request = options.fetchImpl ?? fetch;
  return {
    async send(message: MailMessage): Promise<void> {
      const response = await request("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
      });
      if (!response.ok) {
        throw new Error(`Resend email request failed with HTTP ${response.status}`);
      }
    },
  };
}
