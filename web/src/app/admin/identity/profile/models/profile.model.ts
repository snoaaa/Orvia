import { ActiveSession } from '../../users/models/user.model';

export type PortalUserType = 'platform_admin' | 'school_admin' | 'document_staff' | 'other';

export interface ProfileAssignment {
  id: string;
  role: string;
  roleId: string;
  scope: string;
  schoolId: string;
  schoolName?: string | null;
  schoolStatus?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  permissions: string[];
}

export interface ProfileSchool {
  id: string;
  name: string;
  status: string;
  roles: string[];
  allowedDomains: string[];
}

export interface ProfileGroup {
  groupId: string;
  groupName: string;
  groupType: string;
  schoolId: string;
  schoolName: string;
}

export interface PlatformGovernedSchool {
  schoolId: string;
  schoolName: string;
  schoolStatus: string;
  allowedDomains: string[];
}

export interface PlatformProfileSummary {
  schoolsTotal: number;
  schoolsActive: number;
  schoolsDeactivated: number;
  usersTotal: number;
  usersActive: number;
  usersInvited: number;
  usersSuspended: number;
  rolesTotal: number;
  groupsTotal: number;
  spacesTotal: number;
  documentsTotal: number;
  activeSessionsTotal: number;
  governedSchools?: PlatformGovernedSchool[];
}

export interface SchoolAdminSchoolSummary {
  schoolId: string;
  schoolName: string;
  schoolStatus: string;
  role?: string;
  allowedDomains: string[];
  usersCount: number;
  groupsCount: number;
  spacesCount: number;
  documentsCount: number;
}

export interface SchoolAdminProfileSummary {
  schools: SchoolAdminSchoolSummary[];
  totals: {
    usersCount: number;
    groupsCount: number;
    spacesCount: number;
    documentsCount: number;
  };
}

export interface ManagedSpaceSummary {
  spaceId: string;
  spaceName: string;
  language: string;
  schoolId: string;
  schoolName: string;
  documentsCount: number;
}

export interface DocumentManagerSchoolSummary {
  schoolId: string;
  schoolName: string;
  schoolStatus: string;
  role: string;
  spacesCount: number;
  documentsCount: number;
  publishedDocumentsCount: number;
  processingErrorsCount: number;
}

export interface DocumentManagerProfileSummary {
  multiSchool: boolean;
  schools: DocumentManagerSchoolSummary[];
  managedSpaces?: ManagedSpaceSummary[];
  totals: {
    spacesCount: number;
    documentsCount: number;
    publishedDocumentsCount: number;
    processingErrorsCount: number;
  };
}

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  authProvider: string;
  status: string;
  hasPassword: boolean;
  googleLinked: boolean;
  avatarUrl: string | null;
  portalUserType: PortalUserType;
  portalUserTypeLabel: string;
  portalScopeDescription: string;
  isPlatformAdmin: boolean;
  roles: string[];
  permissions: string[];
  assignments: ProfileAssignment[];
  schools: ProfileSchool[];
  groups: ProfileGroup[];
  sessions: ActiveSession[];
  platformSummary?: PlatformProfileSummary;
  schoolAdminSummary?: SchoolAdminProfileSummary;
  documentManagerSummary?: DocumentManagerProfileSummary;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateMyProfilePayload {
  fullName: string;
}

export interface AvatarUpdateResult {
  avatarUrl: string | null;
  updatedAt: string;
}
