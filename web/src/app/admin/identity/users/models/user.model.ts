export type UserStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED';

export interface UserSchoolAssignment {
  id?: string;
  schoolId: string;
  schoolName?: string;
  roleId?: string;
  role?:
    | string
    | {
        id?: string;
        name: string;
        scope?: 'platform' | 'school' | 'group' | string;
      };
  roleScope?: 'platform' | 'school' | 'group' | string;
  groupId?: string | null;
  groupName?: string | null;
  school?: {
    id: string;
    name: string;
  };
}

export interface AssignableRoleOption {
  id: string;
  name: string;
  scope: 'platform' | 'school' | 'group' | string;
  level: number;
}

export interface SchoolSummaryOption {
  id: string;
  name: string;
  status?: string;
}

export interface UserEntity {
  id: string;
  email: string;
  fullName: string;
  authProvider: string;
  status: UserStatus;
  setupToken?: string | null;
  setupTokenExpiresAt?: string | null;
  /** True when the automatic invitation email was accepted by the mail provider. */
  inviteEmailSent?: boolean;
  createdAt: string;
  updatedAt: string;
  assignments?: UserSchoolAssignment[];
}

export interface PaginatedUsers {
  data: UserEntity[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface SessionDevice {
  id: string;
  platform: string;
  lastSyncAt: string;
}

export interface ActiveSession {
  id: string;
  current: boolean;
  device: SessionDevice | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

export interface UpdateUserPayload {
  email?: string;
  fullName?: string;
}

/**
 * Body of `POST /identity/users/invite` (#58): the invited user joins with Google, so there is no password.
 * `schoolId` is required for a school admin; `role` and `groupId` need it.
 */
export interface InviteUserPayload {
  email: string;
  fullName: string;
  schoolId?: string;
  role?: string;
  /** Group of the school the user joins, optional. */
  groupId?: string;
}

export interface UserListFilter {
  page: number;
  limit: number;
  status?: string;
  search?: string;
  schoolId?: string;
  excludeGroupId?: string;
  role?: string;
  sortBy?: 'createdAt' | 'email' | 'fullName' | 'status';
  sortOrder?: 'asc' | 'desc';
}
