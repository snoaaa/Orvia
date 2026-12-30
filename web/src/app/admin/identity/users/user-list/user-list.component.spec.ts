import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PortalSessionService } from '../../services/portal-session.service';
import { PaginatedUsers, UserEntity } from '../models/user.model';
import { UserManagementService } from '../services/user-management.service';
import { UserListComponent } from './user-list.component';

describe('UserListComponent', () => {
  let component: UserListComponent;
  let fixture: ComponentFixture<UserListComponent>;
  let mockUserService: any;
  let session: PortalSessionService;

  const mockUsers: UserEntity[] = [
    {
      id: 'user-1',
      email: 'active@school.edu',
      fullName: 'Active User',
      authProvider: 'local',
      status: 'ACTIVE',
      createdAt: '2026-10-18T10:00:00.000Z',
      updatedAt: '2026-10-18T10:00:00.000Z'
    },
    {
      id: 'user-2',
      email: 'suspended@school.edu',
      fullName: 'Suspended User',
      authProvider: 'google',
      status: 'SUSPENDED',
      createdAt: '2026-10-19T10:00:00.000Z',
      updatedAt: '2026-10-19T10:00:00.000Z'
    }
  ];

  const mockPaginated: PaginatedUsers = {
    data: mockUsers,
    total: 2,
    page: 1,
    limit: 10,
    totalPages: 1
  };

  beforeEach(async () => {
    mockUserService = {
      getUsers: vi.fn().mockImplementation((filters) => {
        if (filters?.status === 'ACTIVE' && filters?.limit === 1) {
          return of({ data: [], total: 5, page: 1, limit: 1, totalPages: 5 });
        }
        if (filters?.status === 'SUSPENDED' && filters?.limit === 1) {
          return of({ data: [], total: 2, page: 1, limit: 1, totalPages: 2 });
        }
        if (filters?.status === 'INVITED' && filters?.limit === 1) {
          return of({ data: [], total: 1, page: 1, limit: 1, totalPages: 1 });
        }
        return of(mockPaginated);
      }),
      suspendUser: vi.fn().mockReturnValue(of({ ...mockUsers[0], status: 'SUSPENDED' })),
      reactivateUser: vi.fn().mockReturnValue(of({ ...mockUsers[1], status: 'ACTIVE' })),
      resendInvitation: vi.fn().mockReturnValue(of({ ...mockUsers[0], status: 'INVITED', inviteEmailSent: true })),
      getAssignableRoles: vi.fn().mockReturnValue(
        of([
          { id: 'r-pa', name: 'PLATFORM_ADMIN', scope: 'platform', level: 3 },
          { id: 'r-sa', name: 'SCHOOL_ADMIN', scope: 'school', level: 2 },
          { id: 'r-staff', name: 'STAFF', scope: 'school', level: 2 },
          { id: 'r-stu', name: 'STUDENT', scope: 'group', level: 1 }
        ])
      ),
      getSchools: vi.fn().mockReturnValue(of([{ id: 'school-a', name: 'Demo School A' }])),
      extractErrorMessage: vi.fn().mockImplementation((_err, fallback) => fallback || 'Error')
    };

    localStorage.clear();

    await TestBed.configureTestingModule({
      imports: [UserListComponent],
      providers: [
        provideRouter([]),
        PortalSessionService,
        { provide: UserManagementService, useValue: mockUserService }
      ]
    }).compileComponents();

    session = TestBed.inject(PortalSessionService);
    fixture = TestBed.createComponent(UserListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create and load users list and counter badges on init', () => {
    expect(component).toBeTruthy();
    expect(mockUserService.getUsers).toHaveBeenCalled();
    expect(component.users().length).toBe(2);
    expect(component.totalUsers()).toBe(2);
    expect(component.activeCount()).toBe(5);
    expect(component.suspendedCount()).toBe(2);
    expect(component.invitedCount()).toBe(1);
  });

  it('should filter users by status tab', () => {
    component.setStatusFilter('SUSPENDED');
    expect(component.selectedStatus()).toBe('SUSPENDED');
    expect(component.currentPage()).toBe(1);
    expect(mockUserService.getUsers).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'SUSPENDED', page: 1 })
    );
  });

  it('should toggle sort column and direction', () => {
    component.toggleSort('fullName');
    expect(component.sortBy()).toBe('fullName');
    expect(component.sortOrder()).toBe('asc');

    component.toggleSort('fullName');
    expect(component.sortBy()).toBe('fullName');
    expect(component.sortOrder()).toBe('desc');
  });

  it('should clear search term and reset to page 1', () => {
    component.searchTerm.set('test query');
    component.clearSearch();
    expect(component.searchTerm()).toBe('');
    expect(component.currentPage()).toBe(1);
  });

  it('combines the school, role, status and search filters, and resets them all at once (#57)', () => {
    // The school filter only exists for a platform admin; a school admin is pinned to their school.
    session.setUser({
      id: 'pa-1',
      email: 'admin@wamdp.platform',
      fullName: 'Platform Admin',
      status: 'ACTIVE',
      role: 'PLATFORM_ADMIN',
      permissions: ['users:read', 'users:update', 'users:suspend', 'users:assign_role'],
      schoolIds: [],
      isPlatformAdmin: true,
      assignments: []
    });
    fixture.detectChanges();
    mockUserService.getUsers.mockClear();

    component.onSchoolFilterChange('school-a');
    component.onRoleFilterChange('STAFF');
    component.setStatusFilter('ACTIVE');
    component.searchTerm.set('sara');

    expect(component.hasActiveFilters()).toBe(true);
    // Every filter reaches the API together, on the first page.
    component.onRoleFilterChange('STAFF');
    expect(mockUserService.getUsers).toHaveBeenCalledWith(
      expect.objectContaining({ schoolId: 'school-a', role: 'STAFF', status: 'ACTIVE', page: 1 })
    );

    component.resetFilters();

    expect(component.hasActiveFilters()).toBe(false);
    expect(component.selectedSchoolId()).toBe('');
    expect(component.selectedRole()).toBe('ALL');
    expect(component.selectedStatus()).toBe('ALL');
    expect(component.searchTerm()).toBe('');
    expect(component.currentPage()).toBe(1);
    // `resetFilters()` also refreshes the KPI counters (limit 1), so take the list call itself.
    const listCall = mockUserService.getUsers.mock.calls.filter((call: any[]) => call[0]?.limit === 10).at(-1)[0];
    expect(listCall).toMatchObject({ page: 1, status: 'ALL' });
    expect(listCall.schoolId).toBeUndefined();
    expect(listCall.role).toBeUndefined();
  });

  it('should paginate correctly within boundary limits', () => {
    component.goToPage(2);
    // totalPages is 1 in mock, so page should not exceed totalPages
    expect(component.currentPage()).toBe(1);
  });

  it('should trigger suspend modal and suspend user, updating user in list immediately', () => {
    const fakeEvent = { stopPropagation: vi.fn() } as unknown as Event;
    component.openSuspendModal(mockUsers[0], fakeEvent);

    expect(component.modalAction()).toBe('suspend');
    expect(component.targetUser()?.id).toBe('user-1');

    component.confirmModalAction();

    expect(mockUserService.suspendUser).toHaveBeenCalledWith('user-1');
    const updatedUser = component.users().find((u) => u.id === 'user-1');
    expect(updatedUser?.status).toBe('SUSPENDED');
    expect(component.modalAction()).toBeNull();
  });

  it('should trigger reactivate modal and reactivate user, updating user in list immediately', () => {
    const fakeEvent = { stopPropagation: vi.fn() } as unknown as Event;
    component.openReactivateModal(mockUsers[1], fakeEvent);

    expect(component.modalAction()).toBe('reactivate');
    expect(component.targetUser()?.id).toBe('user-2');

    component.confirmModalAction();

    expect(mockUserService.reactivateUser).toHaveBeenCalledWith('user-2');
    const updatedUser = component.users().find((u) => u.id === 'user-2');
    expect(updatedUser?.status).toBe('ACTIVE');
    expect(component.modalAction()).toBeNull();
  });

  it('scopes user management to the school admin school, removes school selector, excludes platform roles, and hides actions on platform admins (#94)', () => {
    session.setUser({
      id: 'sa-1',
      email: 'school.admin@demo.test',
      fullName: 'School A Admin',
      status: 'ACTIVE',
      role: 'SCHOOL_ADMIN',
      permissions: ['users:read', 'users:update', 'users:suspend', 'users:assign_role'],
      schoolIds: ['school-a'],
      schools: [{ id: 'school-a', name: 'Demo School A' }],
      isPlatformAdmin: false,
      assignments: []
    });
    fixture.detectChanges();

    // School selector is hidden for school admin
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('#school-filter-select')).toBeNull();
    expect(el.querySelector('#user-list-fixed-school')?.textContent).toContain('Demo School A');

    // Role list excludes platform-level roles
    const roleNames = component.assignableRoles().map((r) => r.name);
    expect(roleNames).not.toContain('PLATFORM_ADMIN');
    expect(roleNames).toContain('STAFF');

    // School admin cannot touch a platform admin or suspend their own account
    const platformUser: UserEntity = {
      ...mockUsers[0],
      id: 'pa-99',
      assignments: [{ schoolId: 'sys', role: 'PLATFORM_ADMIN', roleScope: 'platform' }]
    };
    expect(component.canTouchUser(platformUser)).toBe(false);
    expect(component.canChangeUserStatus({ ...mockUsers[0], id: 'sa-1' })).toBe(false);
  });

  it('keeps overallTotal unfiltered, clamps past-end empty pages, and reloads on activeSchoolId change', () => {
    expect(component.overallTotal()).toBe(2);

    mockUserService.getUsers.mockImplementationOnce(() =>
      of({ data: [mockUsers[1]], total: 1, page: 1, limit: 10, totalPages: 1 })
    );
    component.setStatusFilter('SUSPENDED');
    expect(component.totalUsers()).toBe(1);
    expect(component.overallTotal()).toBe(2);

    component.resetFilters();
    expect(component.hasActiveFilters()).toBe(false);

    mockUserService.getUsers
      .mockImplementationOnce(() => of({ data: [], total: 15, page: 4, limit: 10, totalPages: 2 }))
      .mockImplementationOnce(() => of({ data: [mockUsers[0]], total: 15, page: 2, limit: 10, totalPages: 2 }));
    component.currentPage.set(4);
    component.loadUsers();
    expect(component.currentPage()).toBe(2);

    session.setUser({
      id: 'multi-sa',
      email: 'multi@school.edu',
      fullName: 'Multi SA',
      status: 'ACTIVE',
      role: 'SCHOOL_ADMIN',
      permissions: ['users:read', 'users:update', 'users:suspend'],
      schoolIds: ['school-a', 'school-b'],
      schools: [
        { id: 'school-a', name: 'School A', status: 'active' },
        { id: 'school-b', name: 'School B', status: 'active' }
      ],
      isPlatformAdmin: false,
      assignments: [
        {
          role: 'SCHOOL_ADMIN',
          scope: 'school',
          schoolId: 'school-a',
          schoolName: 'School A',
          groupId: null,
          permissions: ['users:read', 'users:update', 'users:suspend']
        },
        {
          role: 'CONTENT_MANAGER',
          scope: 'school',
          schoolId: 'school-b',
          schoolName: 'School B',
          groupId: null,
          permissions: ['users:read']
        }
      ]
    });

    const userInB: UserEntity = {
      ...mockUsers[0],
      id: 'user-b',
      assignments: [{ schoolId: 'school-b', role: 'STUDENT', roleScope: 'group' }]
    };
    expect(component.canEditUser(userInB)).toBe(false);
    expect(component.canChangeUserStatus(userInB)).toBe(false);

    mockUserService.getUsers.mockClear();
    session.selectSchool('school-b');
    fixture.detectChanges();
    expect(mockUserService.getUsers).toHaveBeenCalledWith(expect.objectContaining({ schoolId: 'school-b', page: 1 }));
  });

  it('formats deduplicated school names with the active school prioritized first', () => {
    expect(component.getUserSchoolNames({ ...mockUsers[0], assignments: [] })).toBe('—');

    const multiSchoolUser: UserEntity = {
      ...mockUsers[0],
      id: 'multi-u',
      assignments: [
        { schoolId: 'school-a', schoolName: 'Alpha Academy', role: 'TEACHER', roleScope: 'school' },
        { schoolId: 'school-a', schoolName: 'Alpha Academy', role: 'CONTENT_MANAGER', roleScope: 'school' },
        { schoolId: 'school-b', schoolName: 'Beta High', role: 'STUDENT', roleScope: 'group' }
      ]
    };

    session.setUser({
      id: 'pa-1',
      email: 'pa@wamdp.platform',
      fullName: 'Platform Admin',
      status: 'ACTIVE',
      role: 'PLATFORM_ADMIN',
      permissions: ['users:read'],
      schoolIds: [],
      isPlatformAdmin: true,
      assignments: []
    });
    component.selectedSchoolId.set('');
    expect(component.getUserSchoolNames(multiSchoolUser)).toBe('Alpha Academy, Beta High');

    component.selectedSchoolId.set('school-b');
    expect(component.getUserSchoolNames(multiSchoolUser)).toBe('Beta High, Alpha Academy');
  });

  it('enforces INVITED status and school scope when resending invitations and surfaces setup links', () => {
    session.setUser({
      id: 'sa-1',
      email: 'sa@school-a.edu',
      fullName: 'SA',
      status: 'ACTIVE',
      role: 'SCHOOL_ADMIN',
      permissions: ['users:read', 'users:invite'],
      schoolIds: ['school-a'],
      isPlatformAdmin: false,
      assignments: [
        {
          role: 'SCHOOL_ADMIN',
          scope: 'school',
          schoolId: 'school-a',
          groupId: null,
          permissions: ['users:read', 'users:invite']
        }
      ]
    });

    const invitedInA: UserEntity = {
      ...mockUsers[0],
      id: 'inv-a',
      email: 'inv@school-a.edu',
      status: 'INVITED',
      assignments: [{ schoolId: 'school-a', role: 'SCHOOL_ADMIN', roleScope: 'school' }]
    };
    const invitedInB: UserEntity = {
      ...mockUsers[0],
      id: 'inv-b',
      status: 'INVITED',
      assignments: [{ schoolId: 'school-b', role: 'STUDENT', roleScope: 'group' }]
    };

    expect(component.canResendInvitation(invitedInA)).toBe(true);
    expect(component.canResendInvitation(invitedInB)).toBe(false);
    expect(component.canResendInvitation({ ...invitedInA, status: 'ACTIVE' })).toBe(false);

    mockUserService.resendInvitation.mockReturnValueOnce(
      of({ ...invitedInA, setupToken: 'list-tok-999', inviteEmailSent: false })
    );
    component.resendInvitation(invitedInA, new Event('click'));
    expect(mockUserService.resendInvitation).toHaveBeenCalledWith('inv-a');
    expect(component.resentSetupLink()?.link).toContain('/admin/set-first-password/list-tok-999');
  });
});
