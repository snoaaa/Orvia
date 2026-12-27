import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ActiveSessionEntity } from '../../auth/entities/index.js';

export type PortalUserType = 'platform_admin' | 'school_admin' | 'document_staff' | 'other';

export class ProfileAssignmentEntity {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  role!: string;

  @ApiProperty()
  roleId!: string;

  @ApiProperty()
  scope!: string;

  @ApiProperty()
  schoolId!: string;

  @ApiPropertyOptional({ nullable: true })
  schoolName?: string | null;

  @ApiPropertyOptional({ nullable: true })
  schoolStatus?: string | null;

  @ApiPropertyOptional({ nullable: true })
  groupId?: string | null;

  @ApiPropertyOptional({ nullable: true })
  groupName?: string | null;

  @ApiProperty({ type: [String] })
  permissions!: string[];
}

export class ProfileSchoolEntity {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty({ type: [String] })
  roles!: string[];

  @ApiProperty({ type: [String] })
  allowedDomains!: string[];
}

export class ProfileGroupEntity {
  @ApiProperty()
  groupId!: string;

  @ApiProperty()
  groupName!: string;

  @ApiProperty()
  groupType!: string;

  @ApiProperty()
  schoolId!: string;

  @ApiProperty()
  schoolName!: string;
}

export class PlatformGovernedSchoolEntity {
  @ApiProperty()
  schoolId!: string;

  @ApiProperty()
  schoolName!: string;

  @ApiProperty()
  schoolStatus!: string;

  @ApiProperty({ type: [String] })
  allowedDomains!: string[];
}

export class PlatformProfileSummaryEntity {
  @ApiProperty()
  schoolsTotal!: number;

  @ApiProperty()
  schoolsActive!: number;

  @ApiProperty()
  schoolsDeactivated!: number;

  @ApiProperty()
  usersTotal!: number;

  @ApiProperty()
  usersActive!: number;

  @ApiProperty()
  usersInvited!: number;

  @ApiProperty()
  usersSuspended!: number;

  @ApiProperty()
  rolesTotal!: number;

  @ApiProperty()
  groupsTotal!: number;

  @ApiProperty()
  spacesTotal!: number;

  @ApiProperty()
  documentsTotal!: number;

  @ApiProperty()
  activeSessionsTotal!: number;

  @ApiPropertyOptional({ type: [PlatformGovernedSchoolEntity] })
  governedSchools?: PlatformGovernedSchoolEntity[];
}

export class SchoolAdminSchoolSummaryEntity {
  @ApiProperty()
  schoolId!: string;

  @ApiProperty()
  schoolName!: string;

  @ApiProperty()
  schoolStatus!: string;

  @ApiPropertyOptional()
  role?: string;

  @ApiProperty({ type: [String] })
  allowedDomains!: string[];

  @ApiProperty()
  usersCount!: number;

  @ApiProperty()
  groupsCount!: number;

  @ApiProperty()
  spacesCount!: number;

  @ApiProperty()
  documentsCount!: number;
}

export class SchoolAdminProfileSummaryEntity {
  @ApiProperty({ type: [SchoolAdminSchoolSummaryEntity] })
  schools!: SchoolAdminSchoolSummaryEntity[];

  @ApiProperty()
  totals!: {
    usersCount: number;
    groupsCount: number;
    spacesCount: number;
    documentsCount: number;
  };
}

export class ManagedSpaceSummaryEntity {
  @ApiProperty()
  spaceId!: string;

  @ApiProperty()
  spaceName!: string;

  @ApiProperty()
  language!: string;

  @ApiProperty()
  schoolId!: string;

  @ApiProperty()
  schoolName!: string;

  @ApiProperty()
  documentsCount!: number;
}

export class DocumentManagerSchoolSummaryEntity {
  @ApiProperty()
  schoolId!: string;

  @ApiProperty()
  schoolName!: string;

  @ApiProperty()
  schoolStatus!: string;

  @ApiProperty()
  role!: string;

  @ApiProperty()
  spacesCount!: number;

  @ApiProperty()
  documentsCount!: number;

  @ApiProperty()
  publishedDocumentsCount!: number;

  @ApiProperty()
  processingErrorsCount!: number;
}

export class DocumentManagerProfileSummaryEntity {
  @ApiProperty()
  multiSchool!: boolean;

  @ApiProperty({ type: [DocumentManagerSchoolSummaryEntity] })
  schools!: DocumentManagerSchoolSummaryEntity[];

  @ApiPropertyOptional({ type: [ManagedSpaceSummaryEntity] })
  managedSpaces?: ManagedSpaceSummaryEntity[];

  @ApiProperty()
  totals!: {
    spacesCount: number;
    documentsCount: number;
    publishedDocumentsCount: number;
    processingErrorsCount: number;
  };
}

export class AvatarUpdateResultEntity {
  @ApiPropertyOptional({ nullable: true, example: '/profile/avatar?v=9f8e7d6c' })
  avatarUrl!: string | null;

  @ApiProperty()
  updatedAt!: Date;

  constructor(partial: AvatarUpdateResultEntity) {
    Object.assign(this, partial);
  }
}

/** Full self-service profile tailored to the signed-in user's portal type (#393). */
export class UserProfileEntity {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  email!: string;

  @ApiProperty()
  fullName!: string;

  @ApiProperty()
  authProvider!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty()
  hasPassword!: boolean;

  @ApiProperty()
  googleLinked!: boolean;

  @ApiPropertyOptional({ nullable: true })
  avatarUrl!: string | null;

  @ApiProperty({ enum: ['platform_admin', 'school_admin', 'document_staff', 'other'] })
  portalUserType!: PortalUserType;

  @ApiProperty()
  portalUserTypeLabel!: string;

  @ApiProperty()
  portalScopeDescription!: string;

  @ApiProperty()
  isPlatformAdmin!: boolean;

  @ApiProperty({ type: [String] })
  roles!: string[];

  @ApiProperty({ type: [String] })
  permissions!: string[];

  @ApiProperty({ type: [ProfileAssignmentEntity] })
  assignments!: ProfileAssignmentEntity[];

  @ApiProperty({ type: [ProfileSchoolEntity] })
  schools!: ProfileSchoolEntity[];

  @ApiProperty({ type: [ProfileGroupEntity] })
  groups!: ProfileGroupEntity[];

  @ApiProperty({ type: [ActiveSessionEntity] })
  sessions!: ActiveSessionEntity[];

  @ApiPropertyOptional({ type: PlatformProfileSummaryEntity })
  platformSummary?: PlatformProfileSummaryEntity;

  @ApiPropertyOptional({ type: SchoolAdminProfileSummaryEntity })
  schoolAdminSummary?: SchoolAdminProfileSummaryEntity;

  @ApiPropertyOptional({ type: DocumentManagerProfileSummaryEntity })
  documentManagerSummary?: DocumentManagerProfileSummaryEntity;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;

  constructor(partial: UserProfileEntity) {
    Object.assign(this, partial);
  }
}
