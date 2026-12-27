import type { AccessTargetType } from './document-access.model';

/** What the sentence needs: the targets that reach readers, and whether readers can open the document yet. */
export interface AccessAudience {
  readable: boolean;
  targets: readonly { type: AccessTargetType; name: string }[];
}

/** Targets named in a list row before "and N more"; the full sentence is in the tooltip. */
export const ACCESS_SENTENCE_MAX_TARGETS = 3;

const GUEST_ROLE = 'PARENT_GUEST';

const ROLE_LABELS: Readonly<Record<string, string>> = {
  SCHOOL_ADMIN: 'school administrators',
  CONTENT_MANAGER: 'content managers',
  STAFF: 'staff',
  STUDENT: 'students',
  [GUEST_ROLE]: 'parents and guests'
};

/**
 * Who can see a document, in one sentence (#277). Follows the API's rules (§4.7): a document without target is a
 * draft that only its managers see; a school-wide rule does not reach parents and guests; readers see nothing
 * until a version is available.
 */
export function accessSentence(
  audience: AccessAudience,
  maxTargets: number = Number.POSITIVE_INFINITY
): string {
  const parts = audienceParts(audience.targets);
  if (parts.length === 0) return 'Draft: only document managers can see it.';

  const shown = parts.slice(0, maxTargets);
  const hidden = parts.length - shown.length;
  const who = joinWithAnd(hidden > 0 ? [...shown, `${hidden} more`] : shown);
  return audience.readable
    ? `Visible to ${who}.`
    : `Only document managers until a version is available, then visible to ${who}.`;
}

function audienceParts(targets: AccessAudience['targets']): string[] {
  const school = targets.find((t) => t.type === 'school');
  if (!school) return targets.map(targetPhrase);

  // The whole school already includes every other role.
  const guestsToo = targets.some((t) => t.type === 'role' && t.name === GUEST_ROLE);
  const everyone = `everyone at ${school.name}`;
  return [
    guestsToo ? everyone : `${everyone} (except parents and guests)`,
    ...targets.filter((t) => t.type !== 'school' && t.type !== 'role').map(targetPhrase)
  ];
}

function targetPhrase(target: { type: AccessTargetType; name: string }): string {
  switch (target.type) {
    case 'role':
      return ROLE_LABELS[target.name] ?? `the role ${target.name}`;
    case 'class':
      return `class ${target.name}`;
    case 'group':
      return `group ${target.name}`;
    default:
      return target.name;
  }
}

function joinWithAnd(parts: readonly string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
