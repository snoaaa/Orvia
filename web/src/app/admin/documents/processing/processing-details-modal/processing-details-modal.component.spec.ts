import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { GoeyToastService } from 'goey-toast-angular';
import { of, throwError } from 'rxjs';
import { DocumentProcessingStatus } from '../models/processing.model';
import { DocumentProcessingService } from '../services/document-processing.service';
import {
  PROCESSING_DETAILS_REFRESH_MS,
  ProcessingDetailsModalComponent
} from './processing-details-modal.component';

const details = (
  status: string,
  overrides: Partial<DocumentProcessingStatus> = {}
): DocumentProcessingStatus =>
  ({
    documentId: 'd1',
    currentVersion: {
      id: 'v2',
      versionNo: 2,
      status,
      statusError: status === 'error' ? 'Page 3 is unreadable' : null,
      statusChangedAt: '2026-12-08T09:00:00Z'
    },
    steps: [
      {
        id: 'j1',
        versionId: 'v2',
        step: 'ocr',
        status: status === 'error' ? 'failed' : 'in_progress',
        error: status === 'error' ? 'Page 3 is unreadable' : null,
        durationMs: 3420,
        pageCount: 3,
        chunkCount: 0,
        createdAt: '2026-12-08T08:59:00Z',
        updatedAt: '2026-12-08T09:00:00Z'
      }
    ],
    ...overrides
  }) as DocumentProcessingStatus;

describe('ProcessingDetailsModalComponent', () => {
  let fixture: ComponentFixture<ProcessingDetailsModalComponent>;
  let component: ProcessingDetailsModalComponent;
  let service: {
    getStatus: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
    errorMessage: ReturnType<typeof vi.fn>;
  };
  let toast: { success: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };
  let changed: ReturnType<typeof vi.fn>;

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;

  function open(canRetry = true): void {
    fixture.componentRef.setInput('canRetry', canRetry);
    fixture.componentRef.setInput('document', { id: 'd1', title: 'Algebra notes' });
    fixture.detectChanges();
  }

  beforeEach(async () => {
    service = {
      getStatus: vi.fn().mockReturnValue(of(details('error'))),
      retry: vi.fn().mockReturnValue(of({ status: 'pending' })),
      errorMessage: vi.fn().mockReturnValue('API message.')
    };
    toast = { success: vi.fn(), info: vi.fn() };
    await TestBed.configureTestingModule({
      imports: [ProcessingDetailsModalComponent],
      providers: [
        { provide: DocumentProcessingService, useValue: service },
        { provide: GoeyToastService, useValue: toast }
      ]
    }).compileComponents();
    fixture = TestBed.createComponent(ProcessingDetailsModalComponent);
    component = fixture.componentInstance;
    changed = vi.fn();
    component.changed.subscribe(changed);
  });

  afterEach(() => {
    fixture.destroy();
    vi.useRealTimers();
  });

  it('is closed without a document', () => {
    fixture.detectChanges();
    expect(element().querySelector('.modal')).toBeNull();
    expect(service.getStatus).not.toHaveBeenCalled();
  });

  it('shows why processing failed and the steps', () => {
    open();
    expect(service.getStatus).toHaveBeenCalledWith('d1');
    expect(element().querySelector('#processing-details-reason')?.textContent).toContain(
      'Page 3 is unreadable'
    );
    const step = element().querySelector('#processing-steps tbody tr') as HTMLElement;
    expect(step.textContent).toContain('OCR');
    expect(step.textContent).toContain('Failed');
    expect(step.textContent).toContain('3.4 s');
    expect(element().textContent).toContain('Version 2');
  });

  it('gives the last indexing time, also while the document is indexed again (#274)', () => {
    const indexed = () => element().querySelector('#processing-details-indexed')?.textContent;
    const steps = details('error').steps;
    open();
    expect(indexed()).toContain('Never indexed yet');

    const done = { ...steps[0], id: 'j0', status: 'completed', updatedAt: '2026-12-01T09:00:00Z' };
    service.getStatus.mockReturnValue(of(details('indexing', { steps: [done, steps[0]] })));
    component.load();
    fixture.detectChanges();
    expect(indexed()).toContain('Dec 1, 2026');

    service.getStatus.mockReturnValue(of(details('available', { steps: [done] })));
    component.load();
    fixture.detectChanges();
    expect(indexed()).toContain('Dec 8, 2026');
  });

  it('retries a failed document, then follows it while it is processed again', () => {
    open();
    vi.useFakeTimers();
    service.getStatus.mockReturnValue(of(details('pending')));
    (element().querySelector('#processing-retry') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(service.retry).toHaveBeenCalledWith('d1');
    expect(toast.success).toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(component.status()).toBe('pending');
    expect(element().querySelector('#processing-retry')).toBeNull();
    expect(element().querySelector('#processing-details-live')).not.toBeNull();

    service.getStatus.mockReturnValue(of(details('available')));
    vi.advanceTimersByTime(PROCESSING_DETAILS_REFRESH_MS);
    expect(component.status()).toBe('available');
    expect(changed).toHaveBeenCalledTimes(2);

    // Nothing left to follow.
    const calls = service.getStatus.mock.calls.length;
    vi.advanceTimersByTime(PROCESSING_DETAILS_REFRESH_MS * 3);
    expect(service.getStatus.mock.calls.length).toBe(calls);
  });

  it('treats an already restarted document (409) as an update, not an error', () => {
    open();
    service.retry.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 409 })));
    service.getStatus.mockReturnValue(of(details('ocr')));
    component.retry();
    fixture.detectChanges();
    expect(toast.info).toHaveBeenCalledWith('Already restarted', { description: 'API message.' });
    expect(component.retryError()).toBeNull();
    expect(component.status()).toBe('ocr');
  });

  it('shows any other retry error in the dialog', () => {
    open();
    service.retry.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 400 })));
    component.retry();
    fixture.detectChanges();
    expect(element().querySelector('#processing-retry-error')?.textContent).toContain(
      'API message.'
    );
    expect(component.isRetrying()).toBe(false);
  });

  it('offers no retry to users who may not retry', () => {
    open(false);
    expect(element().querySelector('#processing-details-reason')).not.toBeNull();
    expect(element().querySelector('#processing-retry')).toBeNull();
    component.retry();
    expect(service.retry).not.toHaveBeenCalled();
  });

  it('says when the details cannot be loaded, and loads them again', () => {
    service.getStatus.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 500 })));
    open();
    expect(element().querySelector('#processing-details-error')?.textContent).toContain(
      'API message.'
    );
    (element().querySelector('#processing-details-error button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(element().querySelector('#processing-details-reason')).not.toBeNull();
  });

  it('keeps refreshing after a failed automatic refresh', () => {
    vi.useFakeTimers();
    service.getStatus.mockReturnValue(of(details('indexing')));
    open();
    service.getStatus.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 0 })));
    vi.advanceTimersByTime(PROCESSING_DETAILS_REFRESH_MS);
    expect(component.loadError()).toBeNull();
    service.getStatus.mockReturnValue(of(details('available')));
    vi.advanceTimersByTime(PROCESSING_DETAILS_REFRESH_MS);
    expect(component.status()).toBe('available');
  });

  it('stops refreshing when closed, and closes with Escape', () => {
    vi.useFakeTimers();
    service.getStatus.mockReturnValue(of(details('segmentation')));
    open();
    const closed = vi.fn();
    component.closed.subscribe(closed);
    component.onEscape();
    expect(closed).toHaveBeenCalled();
    const calls = service.getStatus.mock.calls.length;
    vi.advanceTimersByTime(PROCESSING_DETAILS_REFRESH_MS * 2);
    expect(service.getStatus.mock.calls.length).toBe(calls);
  });

  it('says when the document has no file', () => {
    service.getStatus.mockReturnValue(of(details('pending', { currentVersion: null, steps: [] })));
    open();
    expect(element().querySelector('#processing-details-no-file')).not.toBeNull();
  });
});
