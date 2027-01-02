import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { PaginatedSchools, SchoolEntity } from '../models/school.model';
import { SchoolManagementService } from './school-management.service';

describe('SchoolManagementService (#53)', () => {
  let service: SchoolManagementService;
  let httpMock: HttpTestingController;

  const school: SchoolEntity = {
    id: 'school-uuid-1',
    name: 'Polytechnic Institute',
    allowedDomains: 'polytechnic.edu',
    domains: ['polytechnic.edu'],
    status: 'active',
    settings: null,
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z'
  };

  const page = (data: SchoolEntity[]): PaginatedSchools => ({
    data,
    total: data.length,
    page: 1,
    limit: 10,
    totalPages: 1
  });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [SchoolManagementService, provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(SchoolManagementService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('lists schools with pagination, and omits the ALL status filter', () => {
    let result: PaginatedSchools | undefined;
    service.getSchools({ page: 2, limit: 25, status: 'ALL', search: ' poly ' }).subscribe((res) => (result = res));

    const req = httpMock.expectOne(
      `${environment.apiUrl}/schools?page=2&limit=25&search=poly`
    );
    expect(req.request.method).toBe('GET');
    req.flush(page([school]));

    expect(result?.data).toHaveLength(1);
    expect(result?.data[0].name).toBe('Polytechnic Institute');
  });

  it('sends the status filter when one is selected', () => {
    service.getSchools({ status: 'deactivated' }).subscribe();

    const req = httpMock.expectOne(`${environment.apiUrl}/schools?page=1&limit=10&status=deactivated`);
    expect(req.request.method).toBe('GET');
    req.flush(page([]));
  });

  it('creates a school through POST /schools with the domains as one comma-separated line', () => {
    let created: SchoolEntity | undefined;
    service
      .createSchool({ name: 'New School', allowedDomains: 'new.edu,other.edu', settings: { maxUsers: 100 } })
      .subscribe((res) => (created = res));

    const req = httpMock.expectOne(`${environment.apiUrl}/schools`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      name: 'New School',
      allowedDomains: 'new.edu,other.edu',
      settings: { maxUsers: 100 }
    });
    req.flush({ ...school, id: 'school-new', name: 'New School' });

    expect(created?.name).toBe('New School');
  });

  it('updates a school through PATCH /schools/{id}', () => {
    service.updateSchool(school.id, { name: 'Renamed', allowedDomains: '' }).subscribe();

    const req = httpMock.expectOne(`${environment.apiUrl}/schools/${school.id}`);
    expect(req.request.method).toBe('PATCH');
    // `''` clears the list, which the API reads as "this school restricts nothing".
    expect(req.request.body).toEqual({ name: 'Renamed', allowedDomains: '' });
    req.flush({ ...school, name: 'Renamed', allowedDomains: '', domains: [] });
  });

  it('deactivates a school through PATCH /schools/{id}/deactivate', () => {
    let updated: SchoolEntity | undefined;
    service.deactivateSchool(school.id).subscribe((res) => (updated = res));

    const req = httpMock.expectOne(`${environment.apiUrl}/schools/${school.id}/deactivate`);
    expect(req.request.method).toBe('PATCH');
    req.flush({ ...school, status: 'deactivated' });

    expect(updated?.status).toBe('deactivated');
  });

  it('reactivates a school through PATCH /schools/{id}/reactivate', () => {
    service.reactivateSchool(school.id).subscribe();

    const req = httpMock.expectOne(`${environment.apiUrl}/schools/${school.id}/reactivate`);
    expect(req.request.method).toBe('PATCH');
    req.flush({ ...school, status: 'active' });
  });

  it('surfaces the message the API sent, and a readable message for 401/403/offline', () => {
    expect(
      service.extractErrorMessage(new HttpErrorResponse({ error: { message: 'School not found' } }), 'fallback')
    ).toBe('School not found');
    expect(
      service.extractErrorMessage(new HttpErrorResponse({ error: { message: ['a', 'b'] } }), 'fallback')
    ).toBe('a. b');
    expect(service.extractErrorMessage(new HttpErrorResponse({ status: 401 }), 'fallback')).toContain(
      'Authentication required'
    );
    expect(service.extractErrorMessage(new HttpErrorResponse({ status: 403 }), 'fallback')).toContain(
      'Permission denied'
    );
    expect(service.extractErrorMessage(new HttpErrorResponse({ status: 0 }), 'fallback')).toContain('Unable to reach the API server');
    expect(service.extractErrorMessage({}, 'fallback')).toBe('fallback');
  });
});
