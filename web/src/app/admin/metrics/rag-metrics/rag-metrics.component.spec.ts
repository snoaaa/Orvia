import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NgApexchartsModule } from 'ng-apexcharts';
import { Subject, of, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import { SpaceManagementService } from '../../documents/spaces/services/space-management.service';
import {
  PortalSessionService,
  PortalSessionUser
} from '../../identity/services/portal-session.service';
import { RagMetricsComponent } from './rag-metrics.component';
import {
  RagMetricsService,
  RagSummary,
  bucketLabel,
  formatLatency,
  formatRate
} from './rag-metrics.service';

const SCHOOL_ADMIN: PortalSessionUser = {
  id: 'admin-a',
  email: 'admin@school.edu',
  fullName: 'Admin A',
  status: 'ACTIVE',
  role: null,
  permissions: ['metrics:view'],
  schoolIds: ['school-a'],
  isPlatformAdmin: false,
  assignments: [
    {
      role: 'SCHOOL_ADMIN',
      scope: 'school',
      schoolId: 'school-a',
      schoolName: 'School A',
      groupId: null,
      permissions: ['metrics:view']
    }
  ]
};
const PLATFORM_ADMIN: PortalSessionUser = {
  ...SCHOOL_ADMIN,
  id: 'pa',
  isPlatformAdmin: true,
  permissions: ['*'],
  schoolIds: [],
  assignments: [
    { role: 'PLATFORM_ADMIN', scope: 'platform', schoolId: '', groupId: null, permissions: ['*'] }
  ]
};

const summary = (requests = 5): RagSummary => ({
  range: '7d',
  scope: 'school',
  since: '2026-12-02T00:00:00.000Z',
  totals: {
    requests,
    errors: requests ? 1 : 0,
    errorRate: requests ? 0.2 : null,
    avgLatencyMs: requests ? 2100 : null,
    p95LatencyMs: requests ? 4000 : null,
    notEnoughEvidence: requests ? 1 : 0,
    notEnoughEvidenceRate: requests ? 0.2 : null,
    reports: requests ? 1 : 0
  },
  series: [
    { bucket: '2026-12-07', requests: 0, errors: 0, avgLatencyMs: null, reports: 0 },
    {
      bucket: '2026-12-08',
      requests,
      errors: requests ? 1 : 0,
      avgLatencyMs: requests ? 2100 : null,
      reports: requests ? 1 : 0
    }
  ]
});

describe('RagMetricsComponent', () => {
  let fixture: ComponentFixture<RagMetricsComponent>;
  let component: RagMetricsComponent;
  let service: { getSummary: ReturnType<typeof vi.fn>; errorMessage: ReturnType<typeof vi.fn> };
  let spaceService: { getAllSchools: ReturnType<typeof vi.fn> };

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const card = (id: string) =>
    (element().querySelector(`[data-rag-card="${id}"]`) as HTMLElement).textContent ?? '';

  function create(user: PortalSessionUser = SCHOOL_ADMIN): void {
    TestBed.inject(PortalSessionService).setUser(user);
    fixture = TestBed.createComponent(RagMetricsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  beforeEach(async () => {
    localStorage.clear();
    service = {
      getSummary: vi.fn().mockReturnValue(of(summary())),
      errorMessage: vi.fn().mockReturnValue('Something went wrong.')
    };
    spaceService = {
      getAllSchools: vi.fn().mockReturnValue(
        of([
          { id: 'school-a', name: 'School A' },
          { id: 'school-b', name: 'School B' }
        ])
      )
    };
    await TestBed.configureTestingModule({
      imports: [RagMetricsComponent],
      providers: [
        provideRouter([]),
        { provide: RagMetricsService, useValue: service },
        { provide: SpaceManagementService, useValue: spaceService }
      ]
    })
      // The charts themselves are ApexCharts' business; the test checks what they are given.
      .overrideComponent(RagMetricsComponent, {
        remove: { imports: [NgApexchartsModule] },
        add: { schemas: [NO_ERRORS_SCHEMA] }
      })
      .compileComponents();
  });

  afterEach(() => {
    fixture?.destroy();
    localStorage.clear();
  });

  it('shows the four cards for the last 7 days', () => {
    create();
    expect(service.getSummary).toHaveBeenCalledWith('7d', undefined);
    expect(card('requests')).toContain('5');
    expect(card('requests')).toContain('20% without enough evidence');
    expect(card('latency')).toContain('2.1 s');
    expect(card('latency')).toContain('within 4.0 s');
    expect(card('errors')).toContain('20%');
    expect(card('errors')).toContain('1 failed requests');
    expect(card('reports')).toContain('1');
    const link = element().querySelector('#rag-metrics-reports-link');
    expect(link?.getAttribute('href')).toBe('/admin/conversations?tab=reports');
  });

  it('feeds the charts with one point per day, latency gaps kept as gaps', () => {
    create();
    expect(component.requestsChart().series).toEqual([
      { name: 'Requests', data: [0, 5] },
      { name: 'Errors', data: [0, 1] }
    ]);
    expect(component.latencyChart().series).toEqual([
      { name: 'Average latency', data: [null, 2100] }
    ]);
    expect(component.requestsChart().xaxis?.categories).toEqual(['Dec 7', 'Dec 8']);
    expect(element().querySelector('#rag-requests-chart')).not.toBeNull();
    expect(element().querySelector('#rag-latency-chart')).not.toBeNull();
  });

  it('says when nothing was recorded, instead of empty charts', () => {
    service.getSummary.mockReturnValue(of(summary(0)));
    create();
    expect(element().querySelector('#rag-metrics-empty')?.textContent).toContain(
      'No chat activity recorded'
    );
    expect(element().querySelector('#rag-requests-chart')).toBeNull();
    expect(card('latency')).toContain('—');
  });

  it('changes period, keeping only the latest answer', () => {
    create();
    const slow = new Subject<RagSummary>();
    const fast = new Subject<RagSummary>();
    service.getSummary.mockReturnValueOnce(slow).mockReturnValueOnce(fast);
    component.onRange('30d');
    component.onRange('12m');
    expect(service.getSummary).toHaveBeenLastCalledWith('12m', undefined);
    fast.next({ ...summary(9), range: '12m' });
    slow.next({ ...summary(3), range: '30d' });
    expect(component.summary()?.range).toBe('12m');
  });

  it('school admins have no school picker; platform admins pick a school', () => {
    create();
    expect(element().querySelector('#rag-metrics-school')).toBeNull();
    expect(spaceService.getAllSchools).not.toHaveBeenCalled();
    fixture.destroy();

    create(PLATFORM_ADMIN);
    expect(element().querySelector('#rag-metrics-school')).not.toBeNull();
    component.onSchool('school-b');
    expect(service.getSummary).toHaveBeenLastCalledWith('7d', 'school-b');
  });

  it('loads the schools when the platform admin profile arrives after the dashboard', () => {
    // No profile yet: the dashboard is built before /auth/me answers.
    fixture = TestBed.createComponent(RagMetricsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    expect(spaceService.getAllSchools).not.toHaveBeenCalled();

    TestBed.inject(PortalSessionService).setUser(PLATFORM_ADMIN);
    fixture.detectChanges();
    TestBed.inject(PortalSessionService).setUser({ ...PLATFORM_ADMIN });
    fixture.detectChanges();
    expect(spaceService.getAllSchools).toHaveBeenCalledTimes(1);
    const options = element().querySelectorAll('#rag-metrics-school option');
    expect(options.length).toBe(3);
  });

  it('shows an error with a retry', () => {
    service.getSummary.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    create();
    expect(element().querySelector('#rag-metrics-error')?.textContent).toContain(
      'Something went wrong.'
    );
    service.getSummary.mockReturnValue(of(summary()));
    (element().querySelector('#rag-metrics-error button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(element().querySelector('#rag-metrics-error')).toBeNull();
    expect(card('requests')).toContain('5');
  });
});

describe('RagMetricsService', () => {
  it('asks for the period and the school', () => {
    TestBed.configureTestingModule({
      providers: [RagMetricsService, provideHttpClient(), provideHttpClientTesting()]
    });
    const service = TestBed.inject(RagMetricsService);
    const http = TestBed.inject(HttpTestingController);
    service.getSummary('30d', 'school-a').subscribe();
    const req = http.expectOne((r) => r.url === `${environment.apiUrl}/rag-performance/summary`);
    expect(req.request.params.get('range')).toBe('30d');
    expect(req.request.params.get('schoolId')).toBe('school-a');
    req.flush(summary());
    service.getSummary('7d').subscribe();
    const plain = http.expectOne((r) => r.url === `${environment.apiUrl}/rag-performance/summary`);
    expect(plain.request.params.has('schoolId')).toBe(false);
    plain.flush(summary());
    http.verify();
  });

  it('formats latencies, rates and axis labels', () => {
    expect(formatLatency(null)).toBe('—');
    expect(formatLatency(850)).toBe('850 ms');
    expect(formatLatency(2100)).toBe('2.1 s');
    expect(formatRate(null)).toBe('—');
    expect(formatRate(0.2)).toBe('20%');
    expect(formatRate(0.025)).toBe('2.5%');
    expect(bucketLabel('2026-12-08')).toBe('Dec 8');
    expect(bucketLabel('2026-12')).toBe('Dec 2026');
  });
});
