import type { AppLocale } from '../../../core/i18n/i18n.types';
import type { AccessTargetType } from './document-access.model';

/** What the sentence needs: the targets that reach readers, and whether readers can open the document yet. */
export interface AccessAudience {
  readable: boolean;
  targets: readonly { type: AccessTargetType; name: string }[];
}

/** Targets named in a list row before "and N more"; the full sentence is in the tooltip. */
export const ACCESS_SENTENCE_MAX_TARGETS = 3;

const GUEST_ROLE = 'PARENT_GUEST';

const ROLE_LABELS: Record<AppLocale, Readonly<Record<string, string>>> = {
  en: {
    SCHOOL_ADMIN: 'school administrators',
    CONTENT_MANAGER: 'content managers',
    STAFF: 'staff',
    STUDENT: 'students',
    [GUEST_ROLE]: 'parents and guests'
  },
  fr: {
    SCHOOL_ADMIN: 'les administrateurs d’école',
    CONTENT_MANAGER: 'les gestionnaires de documents',
    STAFF: 'le personnel',
    STUDENT: 'les élèves',
    [GUEST_ROLE]: 'les parents et invités'
  }
};

/**
 * Who can see a document, in one sentence (#277). Follows the API's rules (§4.7): a document without target is a
 * draft that only its managers see; a school-wide rule does not reach parents and guests; readers see nothing
 * until a version is available.
 */
export function accessSentence(
  audience: AccessAudience,
  maxTargets: number = Number.POSITIVE_INFINITY,
  locale: AppLocale = 'en'
): string {
  const parts = audienceParts(audience.targets, locale);
  if (parts.length === 0) {
    return locale === 'fr'
      ? 'Brouillon : visible uniquement par les gestionnaires de documents.'
      : 'Draft: only document managers can see it.';
  }

  const shown = parts.slice(0, maxTargets);
  const hidden = parts.length - shown.length;
  const moreLabel = locale === 'fr' ? `${hidden} de plus` : `${hidden} more`;
  const who = joinWithAnd(hidden > 0 ? [...shown, moreLabel] : shown, locale);
  if (locale === 'fr') {
    return audience.readable
      ? `Visible par ${who}.`
      : `Uniquement les gestionnaires de documents tant qu’aucune version n’est disponible, puis visible par ${who}.`;
  }
  return audience.readable
    ? `Visible to ${who}.`
    : `Only document managers until a version is available, then visible to ${who}.`;
}

function audienceParts(targets: AccessAudience['targets'], locale: AppLocale): string[] {
  const school = targets.find((t) => t.type === 'school');
  if (!school) return targets.map((t) => targetPhrase(t, locale));

  // The whole school already includes every other role.
  const guestsToo = targets.some((t) => t.type === 'role' && t.name === GUEST_ROLE);
  if (locale === 'fr') {
    const everyone = `tout le monde dans ${school.name}`;
    return [
      guestsToo ? everyone : `${everyone} (sauf les parents et invités)`,
      ...targets.filter((t) => t.type !== 'school' && t.type !== 'role').map((t) => targetPhrase(t, locale))
    ];
  }
  const everyone = `everyone at ${school.name}`;
  return [
    guestsToo ? everyone : `${everyone} (except parents and guests)`,
    ...targets.filter((t) => t.type !== 'school' && t.type !== 'role').map((t) => targetPhrase(t, locale))
  ];
}

function targetPhrase(target: { type: AccessTargetType; name: string }, locale: AppLocale): string {
  if (locale === 'fr') {
    switch (target.type) {
      case 'role':
        return ROLE_LABELS.fr[target.name] ?? `le rôle ${target.name}`;
      case 'class':
        return `la classe ${target.name}`;
      case 'group':
        return `le groupe ${target.name}`;
      default:
        return target.name;
    }
  }
  switch (target.type) {
    case 'role':
      return ROLE_LABELS.en[target.name] ?? `the role ${target.name}`;
    case 'class':
      return `class ${target.name}`;
    case 'group':
      return `group ${target.name}`;
    default:
      return target.name;
  }
}

function joinWithAnd(parts: readonly string[], locale: AppLocale): string {
  if (parts.length < 2) return parts.join('');
  const conjunction = locale === 'fr' ? ' et ' : ' and ';
  return `${parts.slice(0, -1).join(', ')}${conjunction}${parts[parts.length - 1]}`;
}
