import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, ParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { PortalSessionService } from '../../services/portal-session.service';
import { SchoolEntity } from '../models/school.model';
import { SchoolManagementService } from '../services/school-management.service';
import { SchoolDetailComponent } from './school-detail.component';

describe('SchoolDetailComponent', () => {
  let fixture: ComponentFixture<SchoolDetailComponent>;
  let component: SchoolDetailComponent;
  let mockService: any;
  let session: PortalSessionService;
  let paramMap$: BehaviorSubject<ParamMap>;

  const school: SchoolEntity = {
    id: 'school-1',
    name: 'Polytechnic Institute',
    allowedDomains: 'polytechnic.edu,students.polytechnic.edu',
    domains: ['polytechnic.edu', 'students.polytechnic.edu'],
    status: 'active',
    settings: {
      maxUsers: 500,
      contactEmail: 'contact@polytechnic.edu',
      features: ['rag', 'offline'],
      theme: 'light'
    },
    createdAt: '2026-10-18T10:00:00.000Z',
    updatedAt: '2026-10-19T10:00:00.000Z'
  };

  interface SetupOptions {
    routeId?: string | null;
    schoolData?: SchoolEntity;
    loadError?: string;
  }

  const setup = async ({ routeId = 'school-1', schoolData = school, loadError }: SetupOptions = {}) => {
    localStorage.clear();
    paramMap$ = new BehaviorSubject<ParamMap>(convertToParamMap(routeId ? { id: routeId } : {}));
    mockService = {
      getSchoolById: vi.fn().mockReturnValue(loadError ? throwError(() => new Error('boom')) : of(schoolData)),
      extractErrorMessage: vi.fn().mockImplementation((_error, fallback) => loadError ?? fallback ?? 'Error')
    };

    await TestBed.configureTestingModule({
      imports: [SchoolDetailComponent],
      providers: [
        provideRouter([]),
        PortalSessionService,
        { provide: SchoolManagementService, useValue: mockService },
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: paramMap$.asObservable(),
            get snapshot() {
              return { paramMap: paramMap$.value };
            }
          }
        }
      ]
    }).compileComponents();

    session = TestBed.inject(PortalSessionService);
    fixture = TestBed.createComponent(SchoolDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  };

  it('loads the school and exposes its domains, settings and features', async () => {
    await setup();

    expect(mockService.getSchoolById).toHaveBeenCalledWith('school-1');
    expect(component.school()).toEqual(school);
    expect(component.isLoading()).toBe(false);
    expect(component.domains()).toEqual(['polytechnic.edu', 'students.polytechnic.edu']);
    expect(component.maxUsers()).toBe('500');
    expect(component.contactEmail()).toBe('contact@polytechnic.edu');
    expect(component.enabledFeatures()).toEqual(['rag', 'offline']);
    expect(component.otherSettings()).toEqual([{ key: 'theme', value: 'light' }]);
    expect(component.featureLabel('rag')).toBe('RAG answers');
    expect(component.featureLabel('unknown')).toBe('unknown');
  });

  it('falls back to allowedDomains when domains is empty and reports no restriction', async () => {
    await setup({
      schoolData: { ...school, domains: [], allowedDomains: 'a.edu, b.edu', settings: null }
    });

    expect(component.domains()).toEqual(['a.edu', 'b.edu']);
    expect(component.enabledFeatures()).toEqual([]);
    expect(component.maxUsers()).toBeNull();
    expect(component.contactEmail()).toBeNull();
    expect(component.otherSettings()).toEqual([]);
  });

  it('shows the edit action only when the session can update this school', async () => {
    await setup();
    expect(component.canEdit()).toBe(false);

    session.setUser({
      id: 'pa-1',
      email: 'admin@wamdp.platform',
      fullName: 'Platform Admin',
      status: 'ACTIVE',
      role: 'PLATFORM_ADMIN',
      permissions: ['schools:read', 'schools:update'],
      schoolIds: [],
      isPlatformAdmin: true,
      assignments: []
    });
    expect(component.canEdit()).toBe(true);
  });

  it('shows an error with retry when the API fails, and reloads on loadSchool()', async () => {
    await setup({ loadError: 'Permission denied' });
    expect(component.loadError()).toBe('Permission denied');
    expect(component.isLoading()).toBe(false);
    expect(component.school()).toBeNull();

    mockService.extractErrorMessage.mockImplementation((_error: unknown, fallback?: string) => fallback ?? 'Error');
    mockService.getSchoolById.mockReturnValueOnce(of(school));
    component.loadSchool();
    expect(component.loadError()).toBe('');
    expect(component.school()).toEqual(school);
  });

  it('marks a deactivated school and colours the status badge', async () => {
    await setup({ schoolData: { ...school, status: 'deactivated' } });

    expect(component.isDeactivated()).toBe(true);
    expect(component.getStatusBadgeClass('deactivated')).toBe('bg-danger');
    expect(component.getStatusBadgeClass('active')).toBe('bg-success');
  });
});
