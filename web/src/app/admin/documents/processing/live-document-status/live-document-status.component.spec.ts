import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { DocumentProcessingService } from '../services/document-processing.service';
import {
  LIVE_STATUS_REFRESH_MS,
  LiveDocumentStatusComponent
} from './live-document-status.component';

describe('LiveDocumentStatusComponent (#274)', () => {
  let fixture: ComponentFixture<LiveDocumentStatusComponent>;
  const service = { getStatus: vi.fn(), retry: vi.fn(), errorMessage: vi.fn() };

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const answer = (status: string, statusError: string | null = null) =>
    service.getStatus.mockReturnValue(
      of({ documentId: 'd1', currentVersion: { id: 'v1', status, statusError }, steps: [] })
    );
  const wait = () => {
    vi.advanceTimersByTime(LIVE_STATUS_REFRESH_MS);
    fixture.detectChanges();
  };

  function create(): void {
    fixture = TestBed.createComponent(LiveDocumentStatusComponent);
    fixture.componentRef.setInput('documentId', 'd1');
    fixture.detectChanges();
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      imports: [LiveDocumentStatusComponent],
      providers: [{ provide: DocumentProcessingService, useValue: service }]
    });
  });

  afterEach(() => {
    fixture.destroy();
    vi.useRealTimers();
  });

  it('follows the document through every status, then stops', () => {
    answer('pending');
    create();
    expect(text()).toContain('Pending');
    for (const [status, label] of [
      ['ocr', 'OCR'],
      ['segmentation', 'Segmentation'],
      ['indexing', 'Indexing'],
      ['available', 'Available']
    ]) {
      answer(status);
      wait();
      expect(text()).toContain(label);
    }
    const calls = service.getStatus.mock.calls.length;
    vi.advanceTimersByTime(LIVE_STATUS_REFRESH_MS * 5);
    expect(service.getStatus.mock.calls.length).toBe(calls);
  });

  it('shows the reason of a failure, and follows the document again after a retry', () => {
    answer('error', 'Page 3 is unreadable');
    create();
    expect(text()).toContain('Page 3 is unreadable');

    service.retry.mockReturnValue(of({ status: 'pending' }));
    answer('pending');
    (fixture.nativeElement as HTMLElement).querySelector('button')!.click();
    fixture.detectChanges();
    expect(text()).toContain('Pending');
    expect(text()).not.toContain('unreadable');
    answer('available');
    wait();
    expect(text()).toContain('Available');
  });

  it('tries again after a failed request, but not for a document that is gone', () => {
    service.getStatus.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    create();
    answer('indexing');
    wait();
    expect(text()).toContain('Indexing');

    service.getStatus.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
    wait();
    const calls = service.getStatus.mock.calls.length;
    vi.advanceTimersByTime(LIVE_STATUS_REFRESH_MS * 5);
    expect(service.getStatus.mock.calls.length).toBe(calls);
  });

  it('stops when the page is left', () => {
    answer('pending');
    create();
    fixture.destroy();
    vi.advanceTimersByTime(LIVE_STATUS_REFRESH_MS * 5);
    expect(service.getStatus).toHaveBeenCalledOnce();
  });
});
