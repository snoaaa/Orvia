import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import {
  PortalSessionService,
  PortalSessionUser
} from '../../../identity/services/portal-session.service';
import { MonitoredConversationDetail } from '../models/monitoring.model';
import { ConversationMonitoringService } from '../services/conversation-monitoring.service';
import { MonitoredConversationComponent } from './monitored-conversation.component';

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

const DETAIL: MonitoredConversationDetail = {
  id: 'c1',
  title: 'Derivatives',
  user: { id: 'u1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
  school: { id: 'school-a', name: 'School A' },
  space: { id: 'sp1', name: 'Mathematics' },
  messageCount: 4,
  reportCount: 1,
  createdAt: '2026-11-20T09:00:00Z',
  updatedAt: '2026-11-20T10:00:00Z',
  reportedAnswers: [
    {
      id: 'm2',
      content: 'A derivative measures a rate of change [1].',
      modelUsed: 'mock-rag-v1',
      notEnoughEvidence: false,
      question: { id: 'm1', content: 'What is a derivative?', createdAt: '2026-11-20T09:00:00Z' },
      citations: [
        {
          id: 'ref-1',
          marker: 1,
          documentId: 'd1',
          versionId: 'v1',
          documentName: 'Calculus',
          versionNumber: 2,
          pageOrImageId: 'page_3',
          excerpt: 'Rate of change',
          zone: null,
          available: false
        }
      ],
      reports: [
        {
          id: 'r1',
          reason: 'incorrect_citation',
          feedback: 'Wrong page',
          reporter: { id: 'u1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
          createdAt: '2026-11-20T10:05:00Z'
        }
      ],
      createdAt: '2026-11-20T09:00:05Z'
    }
  ]
};

describe('MonitoredConversationComponent', () => {
  let fixture: ComponentFixture<MonitoredConversationComponent>;
  let service: {
    getConversation: ReturnType<typeof vi.fn>;
    errorMessage: ReturnType<typeof vi.fn>;
  };
  let from: string | null;

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;

  function create(): void {
    TestBed.inject(PortalSessionService).setUser(SCHOOL_ADMIN);
    fixture = TestBed.createComponent(MonitoredConversationComponent);
    fixture.detectChanges();
  }

  beforeEach(async () => {
    localStorage.clear();
    from = null;
    service = {
      getConversation: vi.fn().mockReturnValue(of(DETAIL)),
      errorMessage: vi.fn().mockReturnValue('Something went wrong.')
    };
    await TestBed.configureTestingModule({
      imports: [MonitoredConversationComponent],
      providers: [
        provideRouter([]),
        { provide: ConversationMonitoringService, useValue: service },
        {
          provide: ActivatedRoute,
          useFactory: () => ({
            snapshot: {
              paramMap: convertToParamMap({ id: 'c1' }),
              queryParamMap: convertToParamMap(from ? { from } : {})
            }
          })
        }
      ]
    }).compileComponents();
  });

  afterEach(() => {
    fixture?.destroy();
    localStorage.clear();
  });

  it('shows the metadata and the reported answer with its question, sources and reports', () => {
    create();
    expect(service.getConversation).toHaveBeenCalledWith('c1');
    expect(element().querySelector('#monitored-conversation-title')?.textContent).toContain(
      'Derivatives'
    );
    expect(element().querySelector('#monitored-conversation-meta')?.textContent).toContain(
      'Jane Dupont'
    );
    const answer = element().querySelector('.reported-answer') as HTMLElement;
    expect(answer.textContent).toContain('What is a derivative?');
    expect(answer.textContent).toContain('A derivative measures a rate of change [1].');
    expect(answer.textContent).toContain('Calculus');
    expect(answer.textContent).toContain('Page 3');
    expect(answer.textContent).toContain('Source no longer available');
    expect(answer.textContent).toContain('Wrong citation');
    expect(answer.textContent).toContain('Wrong page');
  });

  it('says when nothing was reported', () => {
    service.getConversation.mockReturnValue(of({ ...DETAIL, reportCount: 0, reportedAnswers: [] }));
    create();
    expect(element().querySelector('#monitored-conversation-empty')).not.toBeNull();
    expect(element().querySelector('.reported-answer')).toBeNull();
  });

  it("explains a conversation that cannot be opened (another school's), without a retry", () => {
    service.getConversation.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 404 }))
    );
    create();
    const error = element().querySelector('#monitored-conversation-error') as HTMLElement;
    expect(error.textContent).toContain('belongs to another school');
    expect(error.querySelector('button')).toBeNull();
  });

  it('offers a retry for other errors', () => {
    service.getConversation.mockReturnValueOnce(
      throwError(() => new HttpErrorResponse({ status: 500 }))
    );
    create();
    (element().querySelector('#monitored-conversation-error button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(service.getConversation).toHaveBeenCalledTimes(2);
    expect(element().querySelector('.reported-answer')).not.toBeNull();
  });

  it('goes back to the tab it came from', () => {
    from = 'reports';
    create();
    const back = element().querySelector('[aria-label="Back to conversation monitoring"]');
    expect(back?.getAttribute('href')).toBe('/admin/conversations?tab=reports');
  });
});
