import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { environment } from 'src/environments/environment';
import { portalLandingGuard, portalPermissionGuard, portalProfileGuard } from '../guards/portal-permission.guard';
import { PERMISSION_MENU_MAP } from '../../theme/layouts/admin-layout/navigation/navigation';
import { PortalSessionService, PortalSessionUser } from './portal-session.service';

describe('PortalSessionService & Role Adaptation (Issue #92)', () => {
  let service: PortalSessionService;
  let httpMock: HttpTestingController;
  let routerMock: { navigate: ReturnType<typeof vi.fn>; navigateByUrl: ReturnType<typeof vi.fn> };

  const platformAdminProfile: PortalSessionUser = {
    id: 'pa-1',
    email: 'admin@wamdp.platform',
    fullName: 'Platform Admin',
    status: 'ACTIVE',
    role: 'PLATFORM_ADMIN',
    roles: ['PLATFORM_ADMIN'],
    permissions: [
      'system:manage',
      'schools:create',
      'schools:read',
      'schools:update',
      'schools:delete',
      'users:read',
      'users:update',
      'users:suspend',
      'users:assign_role',
      'groups:read',
      'groups:create',
      'groups:update',
      'groups:delete',
      'groups:manage_members',
      'documents:manage',
      'metrics:view',
      'audit:read'
    ],
    schoolIds: [],
    schools: [],
    isPlatformAdmin: true,
    assignments: [
      {
        role: 'PLATFORM_ADMIN',
        scope: 'platform',
        schoolId: '00000000-0000-0000-0000-000000000001',
        groupId: null,
        permissions: ['*']
      }
    ]
  };

  const schoolAdminProfile: PortalSessionUser = {
    id: 'sa-1',
    email: 'admin.a@demo.test',
    fullName: 'School A Admin',
    status: 'ACTIVE',
    role: 'SCHOOL_ADMIN',
    roles: ['SCHOOL_ADMIN'],
    permissions: [
      'schools:read',
      'schools:update',
      'groups:read',
      'groups:create',
      'groups:update',
      'groups:delete',
      'groups:manage_members',
      'users:invite',
      'users:read',
      'users:update',
      'users:suspend',
      'users:assign_role',
      'spaces:create',
      'spaces:read',
      'documents:manage',
      'documents:read',
      'metrics:view',
      'audit:read'
    ],
    schoolIds: ['school-a'],
    schools: [{ id: 'school-a', name: 'Demo School A' }],
    isPlatformAdmin: false,
    assignments: [
      {
        role: 'SCHOOL_ADMIN',
        scope: 'school',
        schoolId: 'school-a',
        schoolName: 'Demo School A',
        groupId: null,
        permissions: [
          'schools:read',
          'schools:update',
          'groups:read',
          'groups:create',
          'groups:update',
          'groups:delete',
          'groups:manage_members',
          'users:invite',
          'users:read',
          'users:update',
          'users:suspend',
          'users:assign_role',
          'spaces:create',
          'spaces:read',
          'documents:manage',
          'documents:read',
          'metrics:view',
          'audit:read'
        ]
      }
    ]
  };

  const singleSchoolStaffDocProfile: PortalSessionUser = {
    id: 'cm-1',
    email: 'docmgr@demo.test',
    fullName: 'Doc Manager Staff',
    status: 'ACTIVE',
    role: 'STAFF',
    roles: ['STAFF'],
    permissions: ['spaces:read', 'spaces:create', 'documents:read', 'documents:manage'],
    schoolIds: ['school-a'],
    schools: [{ id: 'school-a', name: 'Demo School A' }],
    isPlatformAdmin: false,
    assignments: [
      {
        role: 'STAFF',
        scope: 'school',
        schoolId: 'school-a',
        schoolName: 'Demo School A',
        groupId: null,
        permissions: ['spaces:read', 'spaces:create', 'documents:read', 'documents:manage']
      }
    ]
  };

  const multiSchoolStaffDocProfile: PortalSessionUser = {
    ...singleSchoolStaffDocProfile,
    id: 'cm-multi',
    schoolIds: ['school-a', 'school-b'],
    schools: [
      { id: 'school-a', name: 'Demo School A' },
      { id: 'school-b', name: 'Demo School B' }
    ],
    assignments: [
      {
        role: 'STAFF',
        scope: 'school',
        schoolId: 'school-a',
        schoolName: 'Demo School A',
        groupId: null,
        permissions: ['spaces:read', 'documents:read', 'documents:manage']
      },
      {
        role: 'STAFF',
        scope: 'school',
        schoolId: 'school-b',
        schoolName: 'Demo School B',
        groupId: null,
        permissions: ['spaces:read', 'documents:read', 'documents:manage']
      }
    ]
  };

  beforeEach(() => {
    localStorage.clear();
    routerMock = {
      navigate: vi.fn().mockResolvedValue(true),
      navigateByUrl: vi.fn().mockResolvedValue(true)
    };

    TestBed.configureTestingModule({
      providers: [
        PortalSessionService,
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: routerMock }
      ]
    });

    service = TestBed.inject(PortalSessionService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  function flattenMenuIds(): string[] {
    return service
      .menuItems()
      .flatMap((group) => group.children ?? [])
      .map((item) => item.id);
  }

  it('shows exact menu, all-schools scope, and dashboard landing page for Platform Admin', () => {
    service.setUser(platformAdminProfile);

    expect(flattenMenuIds()).toEqual([
      'dashboard',
      'schools',
      'users',
      'roles',
      'assignments',
      // #54: Groups sits with the other Identity & Access pages (groups:read).
      'groups',
      // #58: inviting a person, single or in bulk (users:invite).
      'invite',
      'spaces',
      'documents',
      'search',
      'ar-fiches',
      'ar-interventions',
      'conversations',
      'metrics',
      'audit',
      // #54: Servers & Database sits under Security & Sessions and is platform-only.
      'system'
    ]);
    expect(service.defaultLandingUrl()).toBe('/admin/dashboard/default');
    expect(service.showSchoolSelector()).toBe(false);
    expect(service.showSchoolColumn()).toBe(true);
    expect(service.hasPermission('schools:delete')).toBe(true);
  });

  it('shows the school list to School Admin (own school only), no Roles, and dashboard landing page', () => {
    service.setUser(schoolAdminProfile);

    // #53: `GET /schools` needs schools:read, which school admins hold, so the menu item is visible;
    // roles still need system:manage, which they do not have.
    expect(flattenMenuIds()).toEqual([
      'dashboard',
      'schools',
      'users',
      'assignments',
      // #54: school admins manage the groups of their own school.
      'groups',
      // #58: school admins invite too (users:invite), single or in bulk.
      'invite',
      'spaces',
      'documents',
      'search',
      'conversations',
      'metrics',
      'audit'
    ]);
    expect(flattenMenuIds()).not.toContain('roles');
    expect(service.defaultLandingUrl()).toBe('/admin/dashboard/default');
    expect(service.activeSchoolId()).toBe('school-a');
    expect(service.activeSchoolName()).toBe('Demo School A');
    expect(service.showSchoolSelector()).toBe(false);
    expect(service.showSchoolColumn()).toBe(false);
    expect(service.hasPermission('schools:delete')).toBe(false);
    expect(service.hasPermission('schools:create')).toBe(false);
  });

  it('shows only the Spaces, Documents and Search menu and defaults to /admin/spaces for Staff with document-management rights', () => {
    service.setUser(singleSchoolStaffDocProfile);

    expect(flattenMenuIds()).toEqual(['spaces', 'documents', 'search']);
    expect(service.defaultLandingUrl()).toBe('/admin/spaces');
    expect(service.showSchoolSelector()).toBe(false);
    expect(service.showSchoolColumn()).toBe(false);

    // Multi-school staff member sees the school selector
    service.setUser(multiSchoolStaffDocProfile);
    expect(service.showSchoolSelector()).toBe(true);
    expect(service.showSchoolColumn()).toBe(true);
    expect(service.activeSchoolId()).toBe('school-a');

    service.selectSchool('school-b');
    expect(service.activeSchoolId()).toBe('school-b');
    expect(service.activeSchoolName()).toBe('Demo School B');
  });

  it('denies portal access and manager menu items when staff only holds narrower rights without documents:manage (#276)', () => {
    service.setUser({
      ...singleSchoolStaffDocProfile,
      id: 'staff-partial',
      permissions: [
        'spaces:read',
        'documents:read',
        'documents:update',
        'spaces:create',
        'documents:publish'
      ],
      assignments: [
        {
          role: 'STAFF',
          scope: 'school',
          schoolId: 'school-a',
          schoolName: 'Demo School A',
          groupId: null,
          permissions: [
            'spaces:read',
            'documents:read',
            'documents:update',
            'spaces:create',
            'documents:publish'
          ]
        }
      ]
    });

    expect(service.hasPortalAccess()).toBe(false);
    expect(service.hasPermission('documents:manage')).toBe(false);
    expect(flattenMenuIds()).toEqual([]);
  });

  it('updates the sidebar menu reactively when switching accounts without page reload', () => {
    service.setUser(platformAdminProfile);
    expect(flattenMenuIds()).toContain('roles');
    expect(flattenMenuIds()).toContain('schools');

    service.clearSession();
    service.setUser(schoolAdminProfile);
    expect(flattenMenuIds()).not.toContain('roles');
    // #53: the school list is readable by a school admin (their own school only).
    expect(flattenMenuIds()).toContain('schools');
    expect(flattenMenuIds()).toContain('users');

    service.clearSession();
    service.setUser(singleSchoolStaffDocProfile);
    expect(flattenMenuIds()).toEqual(['spaces', 'documents', 'search']);
  });

  it('keeps document staff out of Groups even when they hold groups:read to pick publication targets (#277)', () => {
    const permissions = ['groups:read', 'spaces:read', 'documents:read', 'documents:manage'];
    const documentStaff = (extra: string[] = []): PortalSessionUser => ({
      ...singleSchoolStaffDocProfile,
      permissions: [...permissions, ...extra],
      assignments: [
        {
          ...singleSchoolStaffDocProfile.assignments[0],
          permissions: [...permissions, ...extra]
        }
      ]
    });

    service.setUser(documentStaff());
    expect(flattenMenuIds()).toEqual(['spaces', 'documents', 'search']);
    for (const page of ['groups', 'users', 'roles', 'schools', 'audit', 'metrics', 'system']) {
      expect(service.hasPermission(PERMISSION_MENU_MAP[page])).toBe(false);
    }

    // Someone who also manages groups keeps the page.
    service.setUser(documentStaff(['groups:manage_members']));
    expect(flattenMenuIds()).toEqual(['groups', 'spaces', 'documents', 'search']);
  });

  it('blocks direct URL access to hidden pages and redirects to /admin/forbidden via portalPermissionGuard', async () => {
    service.setUser(singleSchoolStaffDocProfile);

    const guard = portalPermissionGuard('users:read');
    const allowed = await firstValueFrom(
      TestBed.runInInjectionContext(() => guard({} as any, { url: '/admin/users' } as any)) as any
    );

    expect(allowed).toBe(false);
    expect(routerMock.navigate).toHaveBeenCalledWith(['/admin/forbidden'], {
      queryParams: { blocked: '/admin/users' }
    });
  });

  it('redirects /admin to the role-appropriate default landing page via portalLandingGuard', async () => {
    service.setUser(singleSchoolStaffDocProfile);

    await firstValueFrom(
      TestBed.runInInjectionContext(() => portalLandingGuard({} as any, {} as any)) as any
    );

    expect(routerMock.navigateByUrl).toHaveBeenCalledWith('/admin/spaces');
  });

  it('loads the user profile from GET /auth/me', () => {
    service.loadProfile().subscribe();
    const req = httpMock.expectOne(`${environment.apiUrl}/auth/me`);
    expect(req.request.method).toBe('GET');
    req.flush(schoolAdminProfile);

    expect(service.user()?.email).toBe('admin.a@demo.test');
    expect(service.activeSchoolId()).toBe('school-a');
  });

  it('synchronizes profile updates and fetches authenticated avatar blob (#394)', () => {
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-avatar');
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    service.setUser(schoolAdminProfile);
    expect(service.initials()).toBe('SA');

    service.syncProfileIdentity({
      fullName: 'Updated Admin',
      avatarUrl: '/profile/avatar?v=abc'
    });

    const avatarReq = httpMock.expectOne(`${environment.apiUrl}/profile/avatar?v=abc`);
    expect(avatarReq.request.method).toBe('GET');
    expect(avatarReq.request.responseType).toBe('blob');
    avatarReq.flush(new Blob(['img'], { type: 'image/png' }));

    expect(service.user()?.fullName).toBe('Updated Admin');
    expect(service.initials()).toBe('UA');
    expect(service.avatarObjectUrl()).toBe('blob:mock-avatar');

    service.syncProfileIdentity({ avatarUrl: null });
    expect(service.avatarObjectUrl()).toBeNull();
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mock-avatar');

    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
  });

  it('allows all 3 portal user types through portalProfileGuard and blocks non-portal users (#394)', async () => {
    for (const user of [platformAdminProfile, schoolAdminProfile, singleSchoolStaffDocProfile]) {
      service.setUser(user);
      const allowed = await firstValueFrom(
        TestBed.runInInjectionContext(() =>
          portalProfileGuard({} as any, { url: '/admin/profile' } as any)
        ) as any
      );
      expect(allowed).toBe(true);
    }

    service.setUser({
      ...singleSchoolStaffDocProfile,
      permissions: ['documents:read'],
      assignments: [
        {
          role: 'STUDENT',
          scope: 'group',
          schoolId: 'school-a',
          groupId: null,
          permissions: ['documents:read']
        }
      ]
    });
    const blocked = await firstValueFrom(
      TestBed.runInInjectionContext(() =>
        portalProfileGuard({} as any, { url: '/admin/profile' } as any)
      ) as any
    );
    expect(blocked).toBe(false);
    expect(routerMock.navigate).toHaveBeenCalledWith(['/admin/forbidden'], {
      queryParams: { blocked: '/admin/profile' }
    });
  });

  describe('logOut()', () => {
    it('revokes the session on the server and clears local tokens and user', () => {
      localStorage.setItem('accessToken', 'tok');
      localStorage.setItem('refreshToken', 'ref');
      service.setUser(platformAdminProfile);

      let completed = false;
      service.logOut().subscribe({ complete: () => (completed = true) });

      const req = httpMock.expectOne(`${environment.apiUrl}/auth/logout`);
      expect(req.request.method).toBe('POST');
      req.flush(null, { status: 204, statusText: 'No Content' });

      expect(completed).toBe(true);
      expect(service.user()).toBeNull();
      expect(localStorage.getItem('accessToken')).toBeNull();
      expect(localStorage.getItem('refreshToken')).toBeNull();
      expect(localStorage.getItem('currentUser')).toBeNull();
    });

    it('still clears the local session when the logout request fails', () => {
      localStorage.setItem('accessToken', 'tok');
      service.setUser(platformAdminProfile);

      service.logOut().subscribe();

      const req = httpMock.expectOne(`${environment.apiUrl}/auth/logout`);
      req.flush('Server error', { status: 500, statusText: 'Server Error' });

      expect(service.user()).toBeNull();
      expect(localStorage.getItem('accessToken')).toBeNull();
    });
  });
});
