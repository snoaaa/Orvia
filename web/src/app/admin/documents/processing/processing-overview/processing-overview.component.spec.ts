import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { of, throwError } from 'rxjs';
import {
  PortalSessionService,
  PortalSessionUser
} from '../../../identity/services/portal-session.service';
import {
  DocumentListFilter,
  DocumentStatus,
  PaginatedDocuments,
  SpaceDocument
} from '../../space-documents/models/document.model';
import { SpaceDocumentService } from '../../space-documents/services/space-document.service';
import { SpaceManagementService } from '../../spaces/services/space-management.service';
import { DocumentProcessingService } from '../services/document-processing.service';
import {
  OVERVIEW_REFRESH_MS,
  OVERVIEW_SEARCH_DEBOUNCE_MS,
  ProcessingOverviewComponent
} from './processing-overview.component';

const MANAGER: PortalSessionUser = {
  id: 'u1',
  email: 'u1@school.edu',
  fullName: 'Manager',
  status: 'ACTIVE',
  role: null,
  permissions: ['documents:manage', 'documents:read'],
  schoolIds: ['school-a'],
  isPlatformAdmin: false,
  assignments: [
    {
      role: 'SCHOOL_ADMIN',
      scope: 'school',
      schoolId: 'school-a',
      schoolName: 'School A',
      groupId: null,
      permissions: ['documents:manage', 'documents:read']
    }
  ]
};

const doc = (id: string, status: DocumentStatus, spaceId = 'sp1'): SpaceDocument => ({
  id,
  spaceId,
  title: `Doc ${id}`,
  author: '',
  tags: '',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-02T10:00:00Z',
  currentVersion: {
    id: `${id}-v`,
    documentId: id,
    versionNo: 1,
    mimeType: 'application/pdf',
    status,
    statusError: status === 'error' ? 'Page 3 is unreadable' : null,
    statusChangedAt: '2026-12-05T10:00:00Z',
    pageCount: 1,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z'
  }
});

const page = (data: SpaceDocument[], total = data.length): PaginatedDocuments => ({
  data,
  total,
  page: 1,
  limit: 10
});

describe('ProcessingOverviewComponent', () => {
  it('says who can see each document (#277)', () => {
    listAnswer = page([
      {
        ...doc('d1', 'available'),
        accessSummary: { readable: true, targets: [{ type: 'class', name: '6e A' }] }
      },
      { ...doc('d2', 'ocr'), accessSummary: { readable: false, targets: [] } }
    ]);
    create();
    const sentences = [...element().querySelectorAll('.access-summary')].map((e) =>
      e.textContent?.trim()
    );
    expect(sentences).toEqual([
      'Visible to class 6e A.',
      'Draft: only document managers can see it.'
    ]);
  });

  let fixture: ComponentFixture<ProcessingOverviewComponent>;
  let component: ProcessingOverviewComponent;
  let counts: { error: number; processing: number };
  let listAnswer: PaginatedDocuments;
  let documentService: {
    getDocuments: ReturnType<typeof vi.fn>;
    errorMessage: ReturnType<typeof vi.fn>;
  };
  let spaceService: { getSpace: ReturnType<typeof vi.fn> };
  const retry = vi.fn();

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;
  /** The list requests (the tab counts ask for one document). */
  const listQueries = (): DocumentListFilter[] =>
    documentService.getDocuments.mock.calls
      .map((c) => c[0])
      .filter((q: DocumentListFilter) => q.limit !== 1);
  const lastListQuery = () => listQueries().at(-1);

  function create(): void {
    TestBed.inject(PortalSessionService).setUser(MANAGER);
    fixture = TestBed.createComponent(ProcessingOverviewComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  beforeEach(async () => {
    localStorage.clear();
    counts = { error: 2, processing: 1 };
    listAnswer = page([doc('d1', 'error'), doc('d2', 'error', 'sp2')]);
    documentService = {
      getDocuments: vi.fn().mockImplementation((q: DocumentListFilter) => {
        if (q.limit === 1) {
          const statuses = q.status as DocumentStatus[];
          return of(page([], statuses.includes('error') ? counts.error : counts.processing));
        }
        return of(listAnswer);
      }),
      errorMessage: vi.fn().mockReturnValue('Something went wrong.')
    };
    spaceService = {
      getSpace: vi
        .fn()
        .mockImplementation((id: string) =>
          id === 'sp2'
            ? throwError(() => new HttpErrorResponse({ status: 404 }))
            : of({ id, schoolId: 'school-a', name: 'Mathematics' })
        )
    };

    await TestBed.configureTestingModule({
      imports: [ProcessingOverviewComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SpaceDocumentService, useValue: documentService },
        { provide: SpaceManagementService, useValue: spaceService },
        {
          provide: DocumentProcessingService,
          useValue: {
            getStatus: vi
              .fn()
              .mockReturnValue(of({ documentId: 'd1', currentVersion: null, steps: [] })),
            retry,
            errorMessage: vi.fn()
          }
        },
        { provide: GoeyToastService, useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }
      ]
    }).compileComponents();
  });

  afterEach(() => {
    fixture?.destroy();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('opens on the errors when there are some, with the tab counts', () => {
    create();
    expect(component.tab()).toBe('errors');
    expect(listQueries()).toEqual([{ page: 1, limit: 10, q: '', status: ['error'] }]);
    expect(element().querySelector('#processing-tab-errors')?.textContent).toContain('2');
    expect(element().querySelector('#processing-tab-processing')?.textContent).toContain('1');
  });

  it('opens on every document when nothing failed', () => {
    counts.error = 0;
    create();
    expect(component.tab()).toBe('all');
    expect(lastListQuery()).toMatchObject({ status: undefined });
  });

  it('lists every document still in processing in one request', () => {
    create();
    component.selectTab('processing');
    expect(lastListQuery()).toMatchObject({
      page: 1,
      status: ['pending', 'ocr', 'segmentation', 'indexing']
    });
  });

  it('shows the space of each document, loaded once, and the failure reason', () => {
    create();
    const rows = element().querySelectorAll('tbody tr');
    expect(rows[0].textContent).toContain('Mathematics');
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('/admin/spaces/sp1/documents');
    expect(rows[0].textContent).toContain('Page 3 is unreadable');
    expect(rows[1].textContent).toContain('Open space');

    component.loadDocuments();
    expect(spaceService.getSpace).toHaveBeenCalledTimes(2);
  });

  it('retries a failed document from its row, then refreshes the page (#274)', () => {
    create();
    retry.mockReturnValue(of({ status: 'pending' }));
    listAnswer = page([doc('d1', 'pending'), doc('d2', 'error', 'sp2')]);
    (element().querySelector('tbody tr .retry-processing') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(retry).toHaveBeenCalledWith('d1');
    const rows = element().querySelectorAll('tbody tr');
    expect(rows[0].textContent).toContain('Pending');
    expect(rows[0].querySelector('.retry-processing')).toBeNull();
    expect(rows[1].querySelector('.retry-processing')).not.toBeNull();
  });

  it('shows when each available document was last indexed (#274)', () => {
    listAnswer = page([doc('d1', 'available'), doc('d2', 'indexing')]);
    create();
    const rows = element().querySelectorAll('tbody tr');
    expect(rows[0].querySelector('.document-indexed-at')?.textContent).toContain('Dec 5, 2026');
    expect(rows[1].querySelector('.document-indexed-at')).toBeNull();
  });

  it('opens the processing details from the status', () => {
    create();
    (element().querySelector('tbody tr .status-badge-button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.detailsTarget()).toEqual({ id: 'd1', title: 'Doc d1' });
    expect(component.canRetryDetails()).toBe(true);
    expect(element().querySelector('app-processing-details-modal .modal')).not.toBeNull();
  });

  it('refreshes by itself while a listed document is processing, counts included', () => {
    vi.useFakeTimers();
    listAnswer = page([doc('d3', 'ocr')]);
    counts.error = 0;
    create();
    const before = documentService.getDocuments.mock.calls.length;
    listAnswer = page([doc('d3', 'available')]);
    vi.advanceTimersByTime(OVERVIEW_REFRESH_MS);
    // The page and both counts.
    expect(documentService.getDocuments.mock.calls.length).toBe(before + 3);
    expect(component.documents()[0].currentVersion?.status).toBe('available');
    const after = documentService.getDocuments.mock.calls.length;
    vi.advanceTimersByTime(OVERVIEW_REFRESH_MS * 3);
    expect(documentService.getDocuments.mock.calls.length).toBe(after);
  });

  it('searches after a pause in typing, from the first page', () => {
    create();
    vi.useFakeTimers();
    component.onSearchChange('alg');
    vi.advanceTimersByTime(OVERVIEW_SEARCH_DEBOUNCE_MS);
    expect(lastListQuery()).toMatchObject({ page: 1, q: 'alg', status: ['error'] });
  });

  it('says why the list failed, with a retry', () => {
    create();
    documentService.getDocuments.mockImplementation((q: DocumentListFilter) =>
      q.limit === 1 ? of(page([], 0)) : throwError(() => new HttpErrorResponse({ status: 500 }))
    );
    component.loadDocuments();
    fixture.detectChanges();
    expect(element().querySelector('#processing-list-error')?.textContent).toContain(
      'Something went wrong.'
    );
  });

  it('describes an empty tab', () => {
    listAnswer = page([]);
    create();
    expect(element().querySelector('#processing-list-empty')?.textContent).toContain(
      'No document failed processing'
    );
  });
});
