import type { Prisma } from '@prisma/client';
import type { DocumentAccessSummaryEntity } from '../entities/document-access-summary.entity.js';
import type { DocumentAccessTargetType } from './document-visibility.util.js';

/** What the access summary of a listed document needs from its rules (#277), read in the same query as the list. */
export const ACCESS_SUMMARY_INCLUDE = {
  select: {
    targetType: true,
    schoolId: true,
    school: { select: { name: true } },
    role: { select: { name: true } },
    group: { select: { name: true, deletedAt: true } },
    user: {
      select: { fullName: true, assignments: { where: { deletedAt: null }, select: { schoolId: true } } },
    },
  },
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
} satisfies Prisma.Document$accessArgs;

type SummaryRule = Prisma.DocumentAccessGetPayload<{ select: typeof ACCESS_SUMMARY_INCLUDE.select }>;

/**
 * Who can see a document besides its managers. Leaves out the rules `matchingAccessRulesWhere` never matches:
 * a deleted group, and a person without an active role in the school of the document.
 */
export function accessSummaryOf(rules: readonly SummaryRule[], readable: boolean): DocumentAccessSummaryEntity {
  return {
    readable,
    targets: rules.flatMap((rule) => {
      const name = effectiveTargetName(rule);
      return name ? [{ type: rule.targetType as DocumentAccessTargetType, name }] : [];
    }),
  };
}

function effectiveTargetName(rule: SummaryRule): string | null {
  switch (rule.targetType) {
    case 'school':
      return rule.school.name;
    case 'role':
      return rule.role?.name ?? null;
    case 'class':
    case 'group':
      return rule.group && !rule.group.deletedAt ? rule.group.name : null;
    case 'user':
      return rule.user?.assignments.some((a) => a.schoolId === rule.schoolId) ? rule.user.fullName : null;
    default:
      return null;
  }
}
