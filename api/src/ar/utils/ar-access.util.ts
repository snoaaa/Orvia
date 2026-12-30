import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { canInSchool } from '../../auth/utils/school-scope.util.js';
import { ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { buildVisibilityContext, buildVisibleSpacesWhere } from '../../documents/utils/space-visibility.util.js';

/**
 * AR access rules (spec §4.7): a fiche is managed in the school of its space by a holder of `ar:manage`;
 * on the mobile app, only published fiches of spaces the user may see are offered (same rule as the space list).
 */
export function assertCanManageAr(actor: AuthenticatedUser, schoolId: string | null | undefined): void {
  if (!schoolId || !canInSchool(actor, 'ar:manage', schoolId)) {
    throw new ForbiddenException('You cannot manage AR assistance for this school');
  }
}

/** Published, non-deleted fiches of the spaces the user may read (mobile AR mode). */
export function visiblePublishedArFicheWhere(actor: AuthenticatedUser): Prisma.ArFicheWhereInput {
  const visibleSpaces = buildVisibleSpacesWhere(buildVisibilityContext(actor));
  return {
    deletedAt: null,
    status: 'published',
    space: { AND: [ACTIVE_SPACE, visibleSpaces] },
  };
}

/** Active space row with the school name used for scoping and responses. */
export const AR_FICHE_INCLUDE = {
  space: {
    select: {
      id: true,
      name: true,
      schoolId: true,
      deletedAt: true,
      school: { select: { name: true } },
    },
  },
  steps: { orderBy: { position: 'asc' } },
} satisfies Prisma.ArFicheInclude;

export type ArFicheRow = Prisma.ArFicheGetPayload<{ include: typeof AR_FICHE_INCLUDE }>;
