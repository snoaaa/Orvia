import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { ActiveSession, PaginatedUsers, UserEntity } from '../models/user.model';
import { UserManagementService } from './user-management.service';

describe('UserManagementService', () => {
  let service: UserManagementService;
  let httpMock: HttpTestingController;

  const mockUser: UserEntity = {
    id: 'user-uuid-1',
    email: 'admin.a@demo.test',
    fullName: 'Admin A',
    authProvider: 'local',
    status: 'ACTIVE',
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z'
  };

  const mockSession: ActiveSession = {
    id: 'session-uuid-1',
    current: true,
    device: { id: 'device-1', platform: 'android', lastSyncAt: '2026-10-20T10:00:00.000Z' },
    ip: '127.0.0.1',
    userAgent: 'Mozilla/5.0',
    createdAt: '2026-10-20T10:00:00.000Z',
    lastUsedAt: '2026-10-20T10:30:00.000Z',
    expiresAt: '2026-11-20T10:00:00.000Z'
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        UserManagementService,
        provideHttpClient(),
        provideHttpClientTesting()
      ]
    });
    service = TestBed.inject(UserManagementService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('should fetch paginated users with query params', () => {
    const mockResponse: PaginatedUsers = {
      data: [mockUser],
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1
    };

    service.getUsers({ page: 1, limit: 10, status: 'ACTIVE', search: 'admin' }).subscribe((res) => {
      expect(res.data.length).toBe(1);
      expect(res.data[0].email).toBe('admin.a@demo.test');
      expect(res.total).toBe(1);
    });

    const req = httpMock.expectOne((r) => r.url === `${environment.apiUrl}/identity/users`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('page')).toBe('1');
    expect(req.request.params.get('limit')).toBe('10');
    expect(req.request.params.get('status')).toBe('ACTIVE');
    expect(req.request.params.get('search')).toBe('admin');
    req.flush(mockResponse);
  });

  it('should fetch user by ID', () => {
    service.getUserById('user-uuid-1').subscribe((user) => {
      expect(user.id).toBe('user-uuid-1');
      expect(user.fullName).toBe('Admin A');
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/users/user-uuid-1`);
    expect(req.request.method).toBe('GET');
    req.flush(mockUser);
  });

  it('should patch user profile via dedicated PATCH /users/:id without status (#95)', () => {
    const updated = { ...mockUser, fullName: 'Admin Updated' };

    service.updateUser('user-uuid-1', { fullName: 'Admin Updated' }).subscribe((user) => {
      expect(user.fullName).toBe('Admin Updated');
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/users/user-uuid-1`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ fullName: 'Admin Updated' });
    expect(req.request.body.status).toBeUndefined();
    req.flush(updated);
  });

  it('should suspend user account via dedicated PATCH /users/:id/suspend endpoint (#95)', () => {
    const suspended = { ...mockUser, status: 'SUSPENDED' as const };

    service.suspendUser('user-uuid-1').subscribe((user) => {
      expect(user.status).toBe('SUSPENDED');
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/users/user-uuid-1/suspend`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({});
    req.flush(suspended);
  });

  it('should reactivate user account via dedicated PATCH /users/:id/reactivate endpoint (#95)', () => {
    const reactivated = { ...mockUser, status: 'ACTIVE' as const };

    service.reactivateUser('user-uuid-1').subscribe((user) => {
      expect(user.status).toBe('ACTIVE');
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/users/user-uuid-1/reactivate`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({});
    req.flush(reactivated);
  });

  it('should fetch user sessions', () => {
    service.getUserSessions('user-uuid-1').subscribe((sessions) => {
      expect(sessions.length).toBe(1);
      expect(sessions[0].id).toBe('session-uuid-1');
      expect(sessions[0].device?.platform).toBe('android');
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/identity/users/user-uuid-1/sessions`);
    expect(req.request.method).toBe('GET');
    req.flush([mockSession]);
  });

  it('should revoke a single user session', () => {
    service.revokeSession('user-uuid-1', 'session-uuid-1').subscribe(() => {
      expect(true).toBe(true);
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/identity/users/user-uuid-1/sessions/session-uuid-1`);
    expect(req.request.method).toBe('DELETE');
    req.flush(null);
  });

  it('should revoke all user sessions', () => {
    service.revokeAllSessions('user-uuid-1').subscribe((res) => {
      expect(res.revoked).toBe(3);
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/identity/users/user-uuid-1/sessions`);
    expect(req.request.method).toBe('DELETE');
    req.flush({ revoked: 3 });
  });

  it('should fetch assignable roles and toggle document-management rights (#94)', () => {
    service.getAssignableRoles('school-a').subscribe((roles) => {
      expect(roles.length).toBe(1);
      expect(roles[0].name).toBe('STAFF');
    });

    const rolesReq = httpMock.expectOne(
      (r) => r.url === `${environment.apiUrl}/assignments/assignable-roles`
    );
    expect(rolesReq.request.params.get('schoolId')).toBe('school-a');
    rolesReq.flush([{ id: 'r1', name: 'STAFF', scope: 'school', level: 2 }]);

    service.setDocumentManagement('user-uuid-1', 'school-a', true).subscribe((res) => {
      expect(res.id).toBe('user-uuid-1');
    });

    const docReq = httpMock.expectOne(
      `${environment.apiUrl}/users/user-uuid-1/document-management`
    );
    expect(docReq.request.method).toBe('POST');
    expect(docReq.request.body).toEqual({ schoolId: 'school-a', granted: true });
    docReq.flush(mockUser);
  });

  it('should paginate across all pages when fetching schools', () => {
    let schools: Array<{ id: string; name: string }> = [];
    service.getSchools().subscribe((res) => {
      schools = res;
    });

    const p1 = httpMock.expectOne(
      (r) =>
        r.url === `${environment.apiUrl}/schools` &&
        r.params.get('page') === '1' &&
        r.params.get('limit') === '100'
    );
    p1.flush({
      data: [{ id: 's1', name: 'School 1' }],
      page: 1,
      totalPages: 2
    });

    const p2 = httpMock.expectOne(
      (r) =>
        r.url === `${environment.apiUrl}/schools` &&
        r.params.get('page') === '2' &&
        r.params.get('limit') === '100'
    );
    p2.flush({
      data: [{ id: 's2', name: 'School 2' }],
      page: 2,
      totalPages: 2
    });

    expect(schools).toEqual([
      { id: 's1', name: 'School 1' },
      { id: 's2', name: 'School 2' }
    ]);
  });

  it('should invite a user through POST /identity/users/invite (#58)', () => {
    let invited: UserEntity | undefined;
    service
      .inviteUser({
        email: 'jane@school.edu',
        fullName: 'Jane Doe',
        schoolId: 'school-1',
        role: 'STUDENT',
        groupId: 'group-1'
      })
      .subscribe((res) => (invited = res));

    const req = httpMock.expectOne(`${environment.apiUrl}/identity/users/invite`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      email: 'jane@school.edu',
      fullName: 'Jane Doe',
      schoolId: 'school-1',
      role: 'STUDENT',
      groupId: 'group-1'
    });
    req.flush({ ...mockUser, id: 'user-invited', email: 'jane@school.edu', status: 'INVITED' });

    expect(invited?.status).toBe('INVITED');
  });

  it('should resend an invitation through POST /identity/users/:id/resend-invite', () => {
    let resent: UserEntity | undefined;
    service.resendInvitation('user-invited').subscribe((res) => (resent = res));

    const req = httpMock.expectOne(`${environment.apiUrl}/identity/users/user-invited/resend-invite`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({});
    req.flush({
      ...mockUser,
      id: 'user-invited',
      status: 'INVITED',
      setupToken: 'new-token',
      inviteEmailSent: true
    });

    expect(resent?.setupToken).toBe('new-token');
    expect(resent?.inviteEmailSent).toBe(true);
  });
});

