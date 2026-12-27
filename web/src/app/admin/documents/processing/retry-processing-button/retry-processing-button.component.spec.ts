import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { GoeyToastService } from 'goey-toast-angular';
import { Subject, of, throwError } from 'rxjs';
import { DocumentProcessingService } from '../services/document-processing.service';
import { RetryProcessingButtonComponent } from './retry-processing-button.component';

describe('RetryProcessingButtonComponent (#274)', () => {
  let fixture: ComponentFixture<RetryProcessingButtonComponent>;
  const service = { retry: vi.fn(), errorMessage: vi.fn() };
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
  const changed = vi.fn();

  const button = () => (fixture.nativeElement as HTMLElement).querySelector('button')!;
  const click = () => {
    button().click();
    fixture.detectChanges();
  };

  beforeEach(() => {
    vi.resetAllMocks();
    service.errorMessage.mockReturnValue('API message.');
    TestBed.configureTestingModule({
      imports: [RetryProcessingButtonComponent],
      providers: [
        { provide: DocumentProcessingService, useValue: service },
        { provide: GoeyToastService, useValue: toast }
      ]
    });
    fixture = TestBed.createComponent(RetryProcessingButtonComponent);
    fixture.componentRef.setInput('documentId', 'd1');
    fixture.componentRef.setInput('documentTitle', 'Algebra');
    fixture.componentInstance.changed.subscribe(changed);
    fixture.detectChanges();
  });

  it('queues the document again, once, and says so', () => {
    const answer = new Subject<unknown>();
    service.retry.mockReturnValue(answer);
    click();
    expect(button().disabled).toBe(true);
    click();
    expect(service.retry).toHaveBeenCalledOnce();
    expect(service.retry).toHaveBeenCalledWith('d1');

    answer.next({ status: 'pending' });
    fixture.detectChanges();
    expect(toast.success).toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    expect(button().disabled).toBe(false);
  });

  it.each([
    [409, true],
    [404, true],
    [403, false],
    [500, false]
  ])('on %i, asks for a refresh: %s', (status, refresh) => {
    service.retry.mockReturnValue(throwError(() => new HttpErrorResponse({ status })));
    click();
    expect(changed).toHaveBeenCalledTimes(refresh ? 1 : 0);
    expect(status === 409 ? toast.info : toast.error).toHaveBeenCalledOnce();
  });

  it('names the document for screen readers and falls back cleanly when untitled', () => {
    service.retry.mockReturnValue(of({}));
    expect(button().getAttribute('aria-label')).toBe('Retry processing Algebra');

    fixture.componentRef.setInput('documentTitle', '');
    fixture.detectChanges();
    expect(button().getAttribute('aria-label')).toBe('Retry processing');

    click();
    expect(toast.success).toHaveBeenCalledWith('Processing restarted', {
      description: 'This document is queued for processing again.'
    });
  });
});
