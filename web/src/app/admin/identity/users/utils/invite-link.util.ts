import { I18nService } from '../../../core/i18n/i18n.service';
import { UserEntity } from '../models/user.model';

/** Builds the absolute URL for an invited administrator's one-time password setup page. */
export function buildAdminSetupLink(token: string): string {
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
  return `${origin}/admin/set-first-password/${token}`;
}

/** Extracts a fallback `{ email, link }` payload when an invitation response carries a fresh setup token. */
export function buildResentSetupLink(user: UserEntity): { email: string; link: string } | null {
  const token = user.setupToken?.trim();
  return token ? { email: user.email, link: buildAdminSetupLink(token) } : null;
}

/** Formats the toast description after resending an invitation (sent vs fallback setup link vs unconfigured). */
export function formatResendInviteDescription(user: UserEntity, i18n: I18nService): string {
  const t = i18n.dict().users;
  if (user.inviteEmailSent) {
    return i18n.format(t.resendInviteSentDesc, { email: user.email });
  }
  if (user.setupToken?.trim()) {
    return i18n.format(t.resendInviteFallbackDesc, { email: user.email });
  }
  return i18n.format(t.resendInviteNotConfiguredDesc, { email: user.email });
}

/** Copies text to the browser clipboard when available, calling `onResult(true | false)`. */
export function copyTextToClipboard(text: string | undefined, onResult: (copied: boolean) => void): void {
  if (!text) return;
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    clipboard.writeText(text).then(
      () => onResult(true),
      () => onResult(false)
    );
  }
}
