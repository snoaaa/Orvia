import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { GroupEntity, PaginatedGroupMembers, PaginatedGroups } from '../models/group.model';
import { GroupManagementService } from './group-management.service';

describe('GroupManagementService (#56)', () => {
  let service: GroupManagementService;
  let httpMock: HttpTestingController;

  const group: GroupEntity = {
    id: 'group-1',
    schoolId: 'school-1',
    schoolName: 'Polytechnic Institute',
    name: 'Class 4-ISI-A',
    type: 'class',
    memberCount: 3,
    createdBy: { id: 'u1', fullName: 'Sara Benali', email: 'sara@school.edu' },
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-21T10:00:00.000Z'
  };

  const page = (data: GroupEntity[]): PaginatedGroups => ({ data, total: data.length, page: 1, limit: 10, totalPages: 1 });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [GroupManagementService, provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(GroupManagementService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('lists groups with search, type and school filters, omitting ALL', () => {
    service.getGroups({ page: 2, limit: 25, search: ' isi ', type: 'class', schoolId: 'school-1' }).subscribe();

    const req = httpMock.expectOne(
      `${environment.apiUrl}/groups?page=2&limit=25&search=isi&type=class&schoolId=school-1`
    );
    expect(req.request.method).toBe('GET');
    req.flush(page([group]));

    service.getGroups({ type: 'ALL' }).subscribe();
    const all = httpMock.expectOne(`${environment.apiUrl}/groups?page=1&limit=10`);
    expect(all.request.method).toBe('GET');
    all.flush(page([]));
  });

  it('creates, updates and deletes a group', () => {
    service.createGroup({ schoolId: 'school-1', name: 'Class 4-ISI-A', type: 'class' }).subscribe();
    const post = httpMock.expectOne(`${environment.apiUrl}/groups`);
    expect(post.request.method).toBe('POST');
    expect(post.request.body).toEqual({ schoolId: 'school-1', name: 'Class 4-ISI-A', type: 'class' });
    post.flush(group);

    service.updateGroup('group-1', { name: 'Renamed', type: 'team' }).subscribe();
    const patch = httpMock.expectOne(`${environment.apiUrl}/groups/group-1`);
    expect(patch.request.method).toBe('PATCH');
    expect(patch.request.body).toEqual({ name: 'Renamed', type: 'team' });
    patch.flush(group);

    service.deleteGroup('group-1').subscribe();
    const del = httpMock.expectOne(`${environment.apiUrl}/groups/group-1`);
    expect(del.request.method).toBe('DELETE');
    del.flush(null, { status: 204, statusText: 'No Content' });
  });

  it("reads a group's roster page by page, with a search", () => {
    let result: PaginatedGroupMembers | undefined;
    service.getMembers('group-1', { page: 2, limit: 25, search: ' sara ' }).subscribe((res) => (result = res));

    const req = httpMock.expectOne(`${environment.apiUrl}/groups/group-1/members?page=2&limit=25&search=sara`);
    expect(req.request.method).toBe('GET');
    req.flush({
      data: [{ userId: 'u1', fullName: 'Sara Benali', email: 'sara@school.edu', status: 'ACTIVE', addedAt: '2026-10-20T10:00:00.000Z' }],
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
      addedLast30Days: 1
    });

    expect(result?.data[0].fullName).toBe('Sara Benali');
    expect(result?.addedLast30Days).toBe(1);
  });

  it('adds and removes members', () => {
    service.addMembers('group-1', ['u1', 'u2']).subscribe();
    const post = httpMock.expectOne(`${environment.apiUrl}/groups/group-1/members`);
    expect(post.request.method).toBe('POST');
    expect(post.request.body).toEqual({ userIds: ['u1', 'u2'] });
    post.flush({ added: ['u1'], alreadyMembers: ['u2'], memberCount: 4 });

    service.removeMember('group-1', 'u1').subscribe();
    const del = httpMock.expectOne(`${environment.apiUrl}/groups/group-1/members/u1`);
    expect(del.request.method).toBe('DELETE');
    del.flush(null, { status: 204, statusText: 'No Content' });
  });

  it('turns API errors into readable messages', () => {
    expect(
      service.extractErrorMessage(new HttpErrorResponse({ error: { message: "A group named 'X' already exists" } }))
    ).toBe("A group named 'X' already exists");
    expect(service.extractErrorMessage(new HttpErrorResponse({ error: { message: ['a', 'b'] } }))).toBe('a. b');
    expect(service.extractErrorMessage(new HttpErrorResponse({ status: 403 }), 'fallback')).toContain('Permission denied');
    expect(service.extractErrorMessage(new HttpErrorResponse({ status: 0 }), 'fallback')).toContain('Unable to reach the API server');
    expect(service.extractErrorMessage({}, 'fallback')).toBe('fallback');
  });
});
