import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { PortalSessionService } from '../services/portal-session.service';
import { UserProfile } from './models/profile.model';
import { ProfileService } from './services/profile.service';
import { UserProfileComponent } from './user-profile.component';

describe('UserProfileComponent (#394)', () => {
  let component: UserProfileComponent;
  let fixture: ComponentFixture<UserProfileComponent>;
  let mockProfileService: any;
  let session: PortalSessionService;

  const baseSessions = [
    {
      id: 'sess-current',
      current: true,
      device: null,
      ip: '127.0.0.1',
      userAgent: 'Chrome Windows',
      createdAt: '2026-12-27T10:00:00.000Z',
      lastUsedAt: '2026-12-27T18:00:00.000Z',
      expiresAt: '2027-01-27T10:00:00.000Z',
    },
    {
      id: 'sess-other',
      current: false,
      device: { id: 'dev-1', platform: 'android', lastSyncAt: '2026-12-27T12:00:00.000Z' },
      ip: '10.0.0.5',
      userAgent: 'Orvia Mobile',
      createdAt: '2026-12-26T08:00:00.000Z',
      lastUsedAt: '2026-12-27T12:00:00.000Z',
      expiresAt: '2027-01-26T08:00:00.000Z',
    },
  ];

  const platformAdminProfile: UserProfile = {
    id: 'pa-1',
    email: 'admin@wamdp.platform',
    fullName: 'Platform Administrator',
    authProvider: 'local',
    status: 'ACTIVE',
    hasPassword: true,
    googleLinked: false,
    avatarUrl: null,
    portalUserType: 'platform_admin',
    portalUserTypeLabel: 'Platform Administrator',
    portalScopeDescription: 'Full platform governance across all schools.',
    isPlatformAdmin: true,
    roles: ['PLATFORM_ADMIN'],
    permissions: ['system:manage', 'schools:read', 'users:read'],
    assignments: [
      {
        id: 'a-1',
        role: 'PLATFORM_ADMIN',
        roleId: 'r-1',
        scope: 'platform',
        schoolId: 'sys-1',
        schoolName: 'WAMDP Platform Administration',
        groupId: null,
        groupName: null,
        permissions: ['system:manage'],
      },
    ],
    schools: [
      {
        id: 'sys-1',
        name: 'WAMDP Platform Administration',
        status: 'active',
        roles: ['PLATFORM_ADMIN'],
        allowedDomains: ['wamdp.platform'],
      },
    ],
    groups: [],
    sessions: baseSessions,
    platformSummary: {
      schoolsTotal: 4,
      schoolsActive: 3,
      schoolsDeactivated: 1,
      usersTotal: 120,
      usersActive: 100,
      usersInvited: 15,
      usersSuspended: 5,
      rolesTotal: 6,
      groupsTotal: 12,
      spacesTotal: 18,
      documentsTotal: 64,
      activeSessionsTotal: 9,
      governedSchools: [
        {
          schoolId: 'sys-1',
          schoolName: 'WAMDP Platform Administration',
          schoolStatus: 'active',
          allowedDomains: ['wamdp.platform'],
        },
        {
          schoolId: 'school-a',
          schoolName: 'Demo School A',
          schoolStatus: 'active',
          allowedDomains: ['demo.test'],
        },
      ],
    },
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-12-27T17:00:00.000Z',
  };

  const schoolAdminProfile: UserProfile = {
    ...platformAdminProfile,
    id: 'sa-1',
    email: 'sa@saintjean.edu',
    fullName: 'School A Admin',
    portalUserType: 'school_admin',
    portalUserTypeLabel: 'School Administrator',
    portalScopeDescription: 'Administration scoped to your assigned school.',
    isPlatformAdmin: false,
    roles: ['SCHOOL_ADMIN'],
    permissions: ['users:read', 'groups:read', 'documents:manage'],
    platformSummary: undefined,
    schoolAdminSummary: {
      schools: [
        {
          schoolId: 'school-a',
          schoolName: 'Saint Jean Ingénieur',
          schoolStatus: 'active',
          role: 'SCHOOL_ADMIN',
          allowedDomains: ['saintjean.edu'],
          usersCount: 42,
          groupsCount: 6,
          spacesCount: 5,
          documentsCount: 28,
        },
      ],
      totals: { usersCount: 42, groupsCount: 6, spacesCount: 5, documentsCount: 28 },
    },
  };

  const documentStaffProfile: UserProfile = {
    ...platformAdminProfile,
    id: 'cm-1',
    email: 'staff@saintjean.edu',
    fullName: 'Document Staff Member',
    authProvider: 'google',
    hasPassword: false,
    googleLinked: true,
    portalUserType: 'document_staff',
    portalUserTypeLabel: 'Staff (Document Management)',
    portalScopeDescription: 'Manage spaces and documents in your assigned schools.',
    isPlatformAdmin: false,
    roles: ['CONTENT_MANAGER'],
    permissions: ['spaces:read', 'documents:read', 'documents:manage'],
    schools: [
      {
        id: 'school-a',
        name: 'Saint Jean Ingénieur',
        status: 'active',
        roles: ['CONTENT_MANAGER'],
        allowedDomains: ['saintjean.edu'],
      },
      {
        id: 'school-b',
        name: 'Saint Jean Management',
        status: 'active',
        roles: ['CONTENT_MANAGER'],
        allowedDomains: ['sjm.edu'],
      },
    ],
    groups: [
      {
        groupId: 'grp-1',
        groupName: 'Academic Secretariat',
        groupType: 'department',
        schoolId: 'school-a',
        schoolName: 'Saint Jean Ingénieur',
      },
    ],
    platformSummary: undefined,
    documentManagerSummary: {
      multiSchool: true,
      schools: [
        {
          schoolId: 'school-a',
          schoolName: 'Saint Jean Ingénieur',
          schoolStatus: 'active',
          role: 'CONTENT_MANAGER',
          spacesCount: 4,
          documentsCount: 19,
          publishedDocumentsCount: 14,
          processingErrorsCount: 1,
        },
        {
          schoolId: 'school-b',
          schoolName: 'Saint Jean Management',
          schoolStatus: 'active',
          role: 'CONTENT_MANAGER',
          spacesCount: 2,
          documentsCount: 7,
          publishedDocumentsCount: 5,
          processingErrorsCount: 0,
        },
      ],
      managedSpaces: [
        {
          spaceId: 'sp-1',
          spaceName: 'Academic Handbook',
          language: 'en',
          schoolId: 'school-a',
          schoolName: 'Saint Jean Ingénieur',
          documentsCount: 12,
        },
      ],
      totals: {
        spacesCount: 6,
        documentsCount: 26,
        publishedDocumentsCount: 19,
        processingErrorsCount: 1,
      },
    },
  };

  async function setupWithProfile(profile: UserProfile) {
    mockProfileService = {
      getProfile: vi.fn().mockReturnValue(of(profile)),
      updateProfile: vi
        .fn()
        .mockImplementation(({ fullName }: { fullName: string }) =>
          of({ ...profile, fullName, updatedAt: '2026-12-27T18:30:00.000Z' }),
        ),
      uploadAvatar: vi
        .fn()
        .mockReturnValue(
          of({ avatarUrl: '/profile/avatar?v=new123', updatedAt: '2026-12-27T18:31:00.000Z' }),
        ),
      removeAvatar: vi
        .fn()
        .mockReturnValue(of({ avatarUrl: null, updatedAt: '2026-12-27T18:32:00.000Z' })),
      revokeOtherSession: vi.fn().mockReturnValue(of(undefined)),
      extractErrorMessage: vi.fn().mockImplementation((_e, fallback) => fallback),
    };

    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [UserProfileComponent],
      providers: [
        PortalSessionService,
        provideRouter([]),
        { provide: ProfileService, useValue: mockProfileService },
      ],
    }).compileComponents();

    session = TestBed.inject(PortalSessionService);
    session.user.set({
      id: profile.id,
      email: profile.email,
      fullName: profile.fullName,
      status: profile.status,
      role: profile.roles[0] ?? null,
      roles: profile.roles,
      permissions: profile.permissions,
      schoolIds: profile.schools.map((s) => s.id),
      schools: profile.schools.map((s) => ({ id: s.id, name: s.name, status: s.status })),
      isPlatformAdmin: profile.isPlatformAdmin,
      assignments: [],
    });

    fixture = TestBed.createComponent(UserProfileComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  afterEach(() => {
    localStorage.clear();
  });

  it('renders Platform Administrator user-specific profile without dashboard KPI stats, raw permission codes, or logout', async () => {
    await setupWithProfile(platformAdminProfile);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#platform-admin-profile-section')).not.toBeNull();
    expect(el.querySelector('#school-admin-profile-section')).toBeNull();
    expect(el.querySelector('#document-staff-profile-section')).toBeNull();
    expect(el.textContent).toContain('Platform Administrator');
    expect(el.textContent).toContain('Demo School A');
    expect(el.textContent).toContain('@demo.test');
    expect(el.textContent).not.toContain('system:manage');
    expect(el.textContent?.toLowerCase()).not.toContain('logout');
  });

  it('renders School Administrator institution scope and allowed domains without platform stats', async () => {
    await setupWithProfile(schoolAdminProfile);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#school-admin-profile-section')).not.toBeNull();
    expect(el.querySelector('#platform-admin-profile-section')).toBeNull();
    expect(el.textContent).toContain('Saint Jean Ingénieur');
    expect(el.textContent).toContain('@saintjean.edu');
    expect(el.textContent).toContain('SCHOOL_ADMIN');
    expect(el.textContent).not.toContain('documents:manage');
  });

  it('renders Document Management Staff assigned schools, groups, and managed spaces', async () => {
    await setupWithProfile(documentStaffProfile);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#document-staff-profile-section')).not.toBeNull();
    expect(el.textContent).toContain('Multi-School Document Portal');
    expect(el.textContent).toContain('Saint Jean Management');
    expect(el.textContent).toContain('Academic Secretariat');
    expect(el.textContent).toContain('Academic Handbook');
    expect(el.textContent).toContain('Google OAuth');
    expect(el.textContent).not.toContain('spaces:read');
  });

  it('updates fullName and synchronizes the navbar session store immediately', async () => {
    await setupWithProfile(schoolAdminProfile);

    component.nameForm.controls.fullName.setValue('Abraham Noumsi');
    component.nameForm.markAsDirty();
    component.saveFullName();

    expect(mockProfileService.updateProfile).toHaveBeenCalledWith({ fullName: 'Abraham Noumsi' });
    expect(component.profile()?.fullName).toBe('Abraham Noumsi');
    expect(session.user()?.fullName).toBe('Abraham Noumsi');
  });

  it('rejects unsupported or oversized avatar files client-side before calling the API', async () => {
    await setupWithProfile(platformAdminProfile);

    const badFile = new File(['<svg></svg>'], 'bad.svg', { type: 'image/svg+xml' });
    component.onAvatarSelected({ target: { files: [badFile], value: 'bad.svg' } } as any);
    expect(mockProfileService.uploadAvatar).not.toHaveBeenCalled();
    expect(component.avatarError()).toContain('Unsupported image format');

    const hugeFile = new File([new Uint8Array(6 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
    component.onAvatarSelected({ target: { files: [hugeFile], value: 'huge.png' } } as any);
    expect(mockProfileService.uploadAvatar).not.toHaveBeenCalled();
    expect(component.avatarError()).toContain('5 MB');
  });

  it('uploads a valid profile picture and updates session avatarUrl', async () => {
    await setupWithProfile(platformAdminProfile);

    const validFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'me.png', {
      type: 'image/png',
    });
    component.onAvatarSelected({ target: { files: [validFile], value: 'me.png' } } as any);

    expect(mockProfileService.uploadAvatar).toHaveBeenCalledWith(validFile);
    expect(component.profile()?.avatarUrl).toBe('/profile/avatar?v=new123');
    expect(session.user()?.avatarUrl).toBe('/profile/avatar?v=new123');
  });

  it('removes a stored profile picture after confirmation', async () => {
    await setupWithProfile({ ...platformAdminProfile, avatarUrl: '/profile/avatar?v=old' });

    component.openRemoveAvatarModal();
    expect(component.modalType()).toBe('remove-avatar');
    component.handleModalConfirm();

    expect(mockProfileService.removeAvatar).toHaveBeenCalled();
    expect(component.profile()?.avatarUrl).toBeNull();
    expect(session.user()?.avatarUrl).toBeNull();
  });

  it('allows revoking non-current sessions while keeping the current session non-revocable', async () => {
    await setupWithProfile(platformAdminProfile);

    component.openRevokeSessionModal(baseSessions[0]);
    expect(component.modalType()).toBeNull();

    component.openRevokeSessionModal(baseSessions[1]);
    expect(component.modalType()).toBe('revoke-session');
    component.handleModalConfirm();

    expect(mockProfileService.revokeOtherSession).toHaveBeenCalledWith('sess-other');
    expect(component.profile()?.sessions.map((s) => s.id)).toEqual(['sess-current']);
  });

  it('shows a retryable error alert if GET /profile fails', async () => {
    await setupWithProfile(platformAdminProfile);
    mockProfileService.getProfile.mockReturnValueOnce(throwError(() => new Error('Network error')));
    component.loadProfile();
    fixture.detectChanges();

    expect(component.loadError()).toBe('Failed to load your profile.');
  });
});
