import type { UserStatus } from '@prisma/client';

/** One role the user holds, where it applies, and what it allows. */
export interface AuthRoleAssignment {
  role: string;
  /** Id of the role (`roles.id`), used to match `document_access.role_id` (#99). */
  roleId?: string;
  /** 'platform' roles apply to every school; 'school' / 'group' roles only to `schoolId`. */
  scope: string;
  schoolId: string;
  schoolName?: string | null;
  schoolStatus?: string | null;
  groupId: string | null;
  permissions: string[];
}

export interface AuthUserSchool {
  id: string;
  name: string;
  status?: string | null;
}

/**
 * The logged-in user, rebuilt from the database on every request (never trusted from the
 * token), so role changes and suspensions apply immediately. Available as `@CurrentUser()`.
 */
export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  status: UserStatus;
  assignments: AuthRoleAssignment[];
  /** Distinct role names the user holds across all assignments. */
  roles?: string[];
  /** Union of the permissions of all assignments. */
  permissions: string[];
  /** Schools the user has any role in. */
  schoolIds: string[];
  /** School details (id, name, status) for the user's assigned schools (#92). */
  schools?: AuthUserSchool[];
  /** Holds a platform-scoped role: acts on every school. */
  isPlatformAdmin: boolean;
  /** Primary role / school (first assignment), e.g. for audit records. */
  role: string | null;
  schoolId: string | null;
  /** Session id carried by the token, if any (set by #12). */
  sessionId: string | null;
  /** Authentication provider ('local' or 'google'). */
  authProvider?: string;
  /** Relative URL for the user's profile picture when set, never a raw storage key (#393). */
  avatarUrl?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Request-scoped access context (§4.5, §4.7, #89):
 * userId, roles, permissions, schoolIds, isPlatformAdmin, and assignments.
 */
export interface AccessContext {
  userId: string;
  email: string;
  fullName: string;
  roles: string[];
  permissions: string[];
  schoolIds: string[];
  isPlatformAdmin: boolean;
  assignments: AuthRoleAssignment[];
}

export interface AccessTokenPayload {
  /** User id. */
  sub: string;
  type: 'access';
  /** Session id (#12). */
  sid?: string;
}
