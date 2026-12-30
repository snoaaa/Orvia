import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MailConfig } from '../config/mail.config.js';

export interface MailResult {
  /** True when the mail provider accepted the message. */
  sent: boolean;
  /** Why the message was not sent (`not_configured` = no API key / sender configured). */
  reason?: 'not_configured' | 'provider_error';
}

export interface InvitationEmailInput {
  to: string;
  fullName: string;
  roleName?: string | null;
  schoolName?: string | null;
}

export interface AdminInvitationEmailInput extends InvitationEmailInput {
  setupToken: string;
  expiresAt: Date;
}

const DEFAULT_MAIL_CONFIG: MailConfig = {
  resendApiKey: '',
  from: '',
  replyTo: null,
  webAppUrl: 'http://localhost:4200',
  resendBaseUrl: 'https://api.resend.com',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function formatExpiry(expiresAt: Date): string {
  return expiresAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function roleSchoolLine(input: InvitationEmailInput): string {
  const parts: string[] = [];
  if (input.roleName) parts.push(input.roleName);
  if (input.schoolName) parts.push(input.schoolName);
  return parts.join(' · ');
}

/**
 * Transactional invitation emails via the Resend HTTP API (no extra dependency).
 *
 * When `RESEND_API_KEY` / `MAIL_FROM` are not configured the service answers `not_configured` and
 * invitation creation keeps working as before (the admin still gets the copyable setup link).
 * Provider errors are logged and never fail the invitation itself.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(private readonly config: ConfigService) {}

  private mailConfig(): MailConfig {
    const raw = this.config.get<MailConfig>('mail') ?? DEFAULT_MAIL_CONFIG;
    return {
      ...raw,
      webAppUrl: raw.webAppUrl.replace(/\/+$/, ''),
      resendBaseUrl: raw.resendBaseUrl.replace(/\/+$/, ''),
    };
  }

  /** True when outgoing email is configured (Resend API key + sender address). */
  isConfigured(): boolean {
    const cfg = this.mailConfig();
    return Boolean(cfg.resendApiKey && cfg.from);
  }

  /** Public portal link sent to invited administrators to choose their first password. */
  buildSetupLink(setupToken: string): string {
    return `${this.mailConfig().webAppUrl}/admin/set-first-password/${encodeURIComponent(setupToken)}`;
  }

  /** Invitation email for an invited administrator (local account): one-time password setup link. */
  async sendAdminInvitation(input: AdminInvitationEmailInput): Promise<MailResult> {
    const setupLink = this.buildSetupLink(input.setupToken);
    const name = input.fullName.trim() || input.to;
    const details = roleSchoolLine(input);
    const expiry = formatExpiry(input.expiresAt);
    const safeName = escapeHtml(name);
    const safeDetails = details ? escapeHtml(details) : '';
    const safeLink = escapeHtml(setupLink);
    const paragraphStyle = 'margin:0 0 14px;font-size:15px;line-height:22px;color:#1f2937;';
    const smallStyle = 'margin:0 0 8px;font-size:13px;line-height:19px;color:#6b7280;';
    const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px;border:1px solid #e5e7eb;">
      <h1 style="margin:0 0 16px;font-size:22px;color:#111827;">You are invited to Orvia</h1>
      <p style="${paragraphStyle}">Hello ${safeName},</p>
      <p style="${paragraphStyle}">
        An Orvia administrator account has been created for you${safeDetails ? ` (${safeDetails})` : ''}.<br />
        Set your password with the one-time link below:
      </p>
      <p style="margin:0 0 18px;">
        <a href="${safeLink}" style="display:inline-block;padding:11px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px;">
          Set my password
        </a>
      </p>
      <p style="${smallStyle}">
        Or copy this link into your browser:<br />
        <a href="${safeLink}" style="color:#2563eb;word-break:break-all;">${safeLink}</a>
      </p>
      <p style="${smallStyle}">This link is single-use and expires on <strong>${escapeHtml(expiry)}</strong> (24 hours after the invitation).</p>
      <p style="${paragraphStyle}">If you were not expecting this invitation, you can ignore this email.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:22px 0;" />
      <h2 style="margin:0 0 12px;font-size:17px;color:#111827;">Vous êtes invité(e) sur Orvia</h2>
      <p style="${paragraphStyle}">Bonjour ${safeName},</p>
      <p style="${paragraphStyle}">
        Un compte administrateur Orvia a été créé pour vous${safeDetails ? ` (${safeDetails})` : ''}.<br />
        Définissez votre mot de passe avec le lien à usage unique ci-dessous :
      </p>
      <p style="margin:0 0 18px;">
        <a href="${safeLink}" style="display:inline-block;padding:11px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px;">
          Définir mon mot de passe
        </a>
      </p>
      <p style="${smallStyle}">
        Ou copiez ce lien dans votre navigateur :<br />
        <a href="${safeLink}" style="color:#2563eb;word-break:break-all;">${safeLink}</a>
      </p>
      <p style="${smallStyle}">Ce lien est à usage unique et expire le <strong>${escapeHtml(expiry)}</strong> (24 heures après l'invitation).</p>
      <p style="${paragraphStyle}">Si vous n'étiez pas à l'origine de cette invitation, ignorez cet e-mail.</p>
      <p style="margin:0;font-size:12px;color:#9ca3af;">Orvia — school document assistant</p>
    </div>
  </body>
</html>`;
    const text = [
      'You are invited to Orvia',
      `Hello ${name},`,
      `An Orvia administrator account has been created for you${details ? ` (${details})` : ''}.`,
      'Set your password with the one-time link below:',
      setupLink,
      `This link is single-use and expires on ${expiry} (24 hours after the invitation).`,
      'If you were not expecting this invitation, you can ignore this email.',
      '',
      'Vous êtes invité(e) sur Orvia',
      `Bonjour ${name},`,
      `Un compte administrateur Orvia a été créé pour vous${details ? ` (${details})` : ''}.`,
      'Définissez votre mot de passe avec le lien à usage unique ci-dessous :',
      setupLink,
      `Ce lien est à usage unique et expire le ${expiry} (24 heures après l'invitation).`,
      "Si vous n'étiez pas à l'origine de cette invitation, ignorez cet e-mail.",
    ].join('\n');
    return this.sendEmail({
      to: input.to,
      subject: 'Orvia — set your password / Définir votre mot de passe',
      html,
      text,
    });
  }

  /** Invitation email for Google-based accounts (students, staff, parents): sign in on mobile with Google. */
  async sendGoogleInvitation(input: InvitationEmailInput): Promise<MailResult> {
    const name = input.fullName.trim() || input.to;
    const details = roleSchoolLine(input);
    const safeName = escapeHtml(name);
    const safeDetails = details ? escapeHtml(details) : '';
    const safeEmail = escapeHtml(input.to);
    const paragraphStyle = 'margin:0 0 14px;font-size:15px;line-height:22px;color:#1f2937;';
    const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px;border:1px solid #e5e7eb;">
      <h1 style="margin:0 0 16px;font-size:22px;color:#111827;">You are invited to Orvia</h1>
      <p style="${paragraphStyle}">Hello ${safeName},</p>
      <p style="${paragraphStyle}">
        You have been invited to Orvia${safeDetails ? ` (${safeDetails})` : ''}.<br />
        Sign in with Google in the Orvia mobile app using <strong>${safeEmail}</strong>.<br />
        No password is needed: your account activates automatically on your first sign-in.
      </p>
      <p style="${paragraphStyle}">If you were not expecting this invitation, you can ignore this email.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:22px 0;" />
      <h2 style="margin:0 0 12px;font-size:17px;color:#111827;">Vous êtes invité(e) sur Orvia</h2>
      <p style="${paragraphStyle}">Bonjour ${safeName},</p>
      <p style="${paragraphStyle}">
        Vous avez été invité(e) sur Orvia${safeDetails ? ` (${safeDetails})` : ''}.<br />
        Connectez-vous avec Google dans l'application mobile Orvia avec <strong>${safeEmail}</strong>.<br />
        Aucun mot de passe n'est nécessaire : votre compte s'active automatiquement à la première connexion.
      </p>
      <p style="${paragraphStyle}">Si vous n'étiez pas à l'origine de cette invitation, ignorez cet e-mail.</p>
      <p style="margin:0;font-size:12px;color:#9ca3af;">Orvia — school document assistant</p>
    </div>
  </body>
</html>`;
    const text = [
      'You are invited to Orvia',
      `Hello ${name},`,
      `You have been invited to Orvia${details ? ` (${details})` : ''}.`,
      `Sign in with Google in the Orvia mobile app using ${input.to}.`,
      'No password is needed: your account activates automatically on your first sign-in.',
      'If you were not expecting this invitation, you can ignore this email.',
      '',
      'Vous êtes invité(e) sur Orvia',
      `Bonjour ${name},`,
      `Vous avez été invité(e) sur Orvia${details ? ` (${details})` : ''}.`,
      `Connectez-vous avec Google dans l'application mobile Orvia avec ${input.to}.`,
      "Aucun mot de passe n'est nécessaire : votre compte s'active automatiquement à la première connexion.",
      "Si vous n'étiez pas à l'origine de cette invitation, ignorez cet e-mail.",
    ].join('\n');
    return this.sendEmail({
      to: input.to,
      subject: 'Orvia — you are invited / Vous êtes invité(e)',
      html,
      text,
    });
  }

  private async sendEmail(message: { to: string; subject: string; html: string; text: string }): Promise<MailResult> {
    const cfg = this.mailConfig();
    if (!cfg.resendApiKey || !cfg.from) {
      this.logger.warn('Invitation email skipped: RESEND_API_KEY / MAIL_FROM is not configured');
      return { sent: false, reason: 'not_configured' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`${cfg.resendBaseUrl}/emails`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: cfg.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.logger.warn(`Invitation email failed: provider HTTP ${response.status} ${detail.slice(0, 200)}`);
        return { sent: false, reason: 'provider_error' };
      }
      return { sent: true };
    } catch (error) {
      this.logger.warn(`Invitation email failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      return { sent: false, reason: 'provider_error' };
    } finally {
      clearTimeout(timer);
    }
  }
}
