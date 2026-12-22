import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import {
  PortalSessionService,
  PortalSessionUser
} from '../../../identity/services/portal-session.service';
import { SpaceManagementService } from '../../../documents/spaces/services/space-management.service';
import { AnswerReport, MonitoredConversation, Paginated } from '../models/monitoring.model';
import { ConversationMonitoringService } from '../services/conversation-monitoring.service';
import {
  ConversationMonitoringComponent,
  MONITORING_SEARCH_DEBOUNCE_MS
} from './conversation-monitoring.component';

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

const conversation = (id: string, reportCount = 0): MonitoredConversation => ({
  id,
  title: `Conversation ${id}`,
  user: { id: 'u1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
  school: { id: 'school-a', name: 'School A' },
  space: { id: 'sp1', name: 'Mathematics' },
  messageCount: 4,
  reportCount,
  createdAt: '2026-11-20T09:00:00Z',
  updatedAt: '2026-11-20T10:00:00Z'
});

const report = (id: string): AnswerReport => ({
  id,
  messageId: `m-${id}`,
  userId: 'u1',
  reason: 'incorrect_citation',
  feedback: 'Wrong page',
  reporter: { id: 'u1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
  conversationId: 'c1',
  conversationTitle: 'Derivatives',
  schoolId: 'school-a',
  messageContent: 'A derivative measures a rate of change [1].',
  createdAt: '2026-11-20T10:05:00Z'
});

const page = <T>(data: T[], total = data.length): Paginated<T> => ({
  data,
  total,
  page: 1,
  limit: 10
});

describe('ConversationMonitoringComponent', () => {
  let fixture: ComponentFixture<ConversationMonitoringComponent>;
  let component: ConversationMonitoringComponent;
  let service: {
    getConversations: ReturnType<typeof vi.fn>;
    getReports: ReturnType<typeof vi.fn>;
    errorMessage: ReturnType<typeof vi.fn>;
  };
  let spaceService: { getAllSchools: ReturnType<typeof vi.fn> };
  let router: Router;
  let queryTab: string | null;

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const lastConversationQuery = () => service.getConversations.mock.calls.at(-1)?.[0];
  const lastReportQuery = () => service.getReports.mock.calls.at(-1)?.[0];

  function create(user: PortalSessionUser = SCHOOL_ADMIN): void {
    TestBed.inject(PortalSessionService).setUser(user);
    fixture = TestBed.createComponent(ConversationMonitoringComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  beforeEach(async () => {
    localStorage.clear();
    queryTab = null;
    service = {
      getConversations: vi
        .fn()
        .mockReturnValue(of(page([conversation('c1', 1), conversation('c2')]))),
      getReports: vi.fn().mockReturnValue(of(page([report('r1')]))),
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
      imports: [ConversationMonitoringComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ConversationMonitoringService, useValue: service },
        { provide: SpaceManagementService, useValue: spaceService },
        {
          provide: ActivatedRoute,
          useFactory: () => ({
            snapshot: {
              queryParamMap: convertToParamMap(queryTab ? { tab: queryTab } : {}),
              paramMap: convertToParamMap({})
            }
          })
        }
      ]
    }).compileComponents();
    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
  });

  afterEach(() => {
    fixture?.destroy();
    vi.useRealTimers();
    localStorage.clear();
  });

  describe('conversations', () => {
    it('lists the conversations as metadata, with links to their reported answers', () => {
      create();
      expect(lastConversationQuery()).toEqual({
        page: 1,
        limit: 10,
        schoolId: undefined,
        user: '',
        from: undefined,
        to: undefined,
        reported: undefined
      });
      const rows = element().querySelectorAll('tbody tr');
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('Conversation c1');
      expect(rows[0].textContent).toContain('Jane Dupont');
      expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('/admin/conversations/c1');
      expect(element().querySelector('#monitoring-privacy-note')).not.toBeNull();
      // The reports load only when their tab is opened.
      expect(service.getReports).not.toHaveBeenCalled();
    });

    it('a school admin has no school filter or column', () => {
      create();
      expect(element().querySelector('#monitoring-school-filter')).toBeNull();
      expect(element().querySelector('thead')?.textContent).not.toContain('SCHOOL');
      expect(spaceService.getAllSchools).not.toHaveBeenCalled();
    });

    it('a platform admin filters by school, which applies to both tabs', () => {
      create(PLATFORM_ADMIN);
      expect(element().querySelector('thead')?.textContent).toContain('SCHOOL');
      component.onSchoolFilter('school-b');
      expect(lastConversationQuery()).toMatchObject({ page: 1, schoolId: 'school-b' });
      component.selectTab('reports');
      expect(lastReportQuery()).toMatchObject({ schoolId: 'school-b' });
    });

    it('filters on user (after a pause in typing), dates and reports', () => {
      create();
      vi.useFakeTimers();
      component.onUserSearch('dup');
      component.onUserSearch('dupont');
      const before = service.getConversations.mock.calls.length;
      vi.advanceTimersByTime(MONITORING_SEARCH_DEBOUNCE_MS);
      expect(service.getConversations.mock.calls.length).toBe(before + 1);
      expect(lastConversationQuery()).toMatchObject({ user: 'dupont', page: 1 });

      component.onFromDate('2026-11-01');
      component.onToDate('2026-11-30');
      component.onReportedOnly(true);
      expect(lastConversationQuery()).toMatchObject({
        from: '2026-11-01',
        to: '2026-11-30',
        reported: true
      });

      component.clearConversationFilters();
      expect(lastConversationQuery()).toMatchObject({
        user: '',
        from: undefined,
        to: undefined,
        reported: undefined
      });
    });

    it('warns when the dates are the wrong way round', () => {
      create();
      component.onFromDate('2026-11-30');
      component.onToDate('2026-11-01');
      fixture.detectChanges();
      expect(element().querySelector('#monitoring-dates-inverted')).not.toBeNull();
    });

    it('keeps only the answer of the latest request', () => {
      create();
      const slow = new Subject<Paginated<MonitoredConversation>>();
      const fast = new Subject<Paginated<MonitoredConversation>>();
      service.getConversations.mockReturnValueOnce(slow).mockReturnValueOnce(fast);
      component.loadConversations();
      component.loadConversations();
      fast.next(page([conversation('new')]));
      slow.next(page([conversation('old')]));
      expect(component.conversations.items().map((c) => c.id)).toEqual(['new']);
    });

    it('shows an error with a retry', () => {
      service.getConversations.mockReturnValue(
        throwError(() => new HttpErrorResponse({ status: 500 }))
      );
      create();
      expect(element().querySelector('#monitoring-conversations-error')?.textContent).toContain(
        'Something went wrong.'
      );
      service.getConversations.mockReturnValue(of(page([conversation('c1')])));
      component.loadConversations();
      expect(component.conversations.error()).toBe('');
    });

    it('pages', () => {
      service.getConversations.mockReturnValue(of(page([conversation('c1')], 30)));
      create();
      component.goToConversationPage(2);
      expect(lastConversationQuery()).toMatchObject({ page: 2 });
      component.changeConversationPageSize(50);
      expect(lastConversationQuery()).toMatchObject({ page: 1, limit: 50 });
    });
  });

  describe('reported answers', () => {
    it('lists the reports with their reason, comment, reporter and conversation', () => {
      create();
      component.selectTab('reports');
      fixture.detectChanges();
      expect(router.navigate).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ queryParams: { tab: 'reports' } })
      );
      const row = element().querySelector('tbody tr') as HTMLElement;
      expect(row.textContent).toContain('Wrong citation');
      expect(row.textContent).toContain('Wrong page');
      expect(row.textContent).toContain('Jane Dupont');
      expect(row.textContent).toContain('A derivative measures a rate of change');
      expect(row.querySelector('a')?.getAttribute('href')).toBe(
        '/admin/conversations/c1?from=reports'
      );
    });

    it('opens on the reports when the address asks for them, and filters by reason', () => {
      queryTab = 'reports';
      create();
      expect(component.tab()).toBe('reports');
      expect(service.getConversations).not.toHaveBeenCalled();
      component.onReasonFilter('hallucination');
      expect(lastReportQuery()).toMatchObject({ page: 1, reason: 'hallucination' });
    });

    it('describes an empty list', () => {
      service.getReports.mockReturnValue(of(page([])));
      queryTab = 'reports';
      create();
      expect(element().querySelector('#monitoring-reports-empty')?.textContent).toContain(
        'No answer was reported'
      );
    });
  });
});
