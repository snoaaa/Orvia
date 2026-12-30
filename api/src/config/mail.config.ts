export interface MailConfig {
  /** Resend API key (https://resend.com). Empty = automatic email delivery disabled. */
  resendApiKey: string;
  /** Sender shown in the From header (must use a domain verified in Resend). */
  from: string;
  /** Optional Reply-To address. */
  replyTo: string | null;
  /** Public URL of the web portal, used to build the administrator setup link. */
  webAppUrl: string;
  /** Override for tests / compatible gateways; defaults to the Resend API. */
  resendBaseUrl: string;
}

export const mailConfig = (): { mail: MailConfig } => ({
  mail: {
    resendApiKey: (process.env.RESEND_API_KEY ?? '').trim(),
    from: (process.env.MAIL_FROM ?? '').trim(),
    replyTo: (process.env.MAIL_REPLY_TO ?? '').trim() || null,
    webAppUrl: (process.env.WEB_APP_URL ?? 'http://localhost:4200').trim().replace(/\/+$/, ''),
    resendBaseUrl: (process.env.RESEND_API_BASE_URL ?? 'https://api.resend.com').trim().replace(/\/+$/, ''),
  },
});
