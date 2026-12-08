import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { formatDuration, jobStatusOption, processingStepLabel } from '../models/processing.model';
import { DocumentProcessingService } from './document-processing.service';

describe('DocumentProcessingService', () => {
  let service: DocumentProcessingService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/documents`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [DocumentProcessingService, provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(DocumentProcessingService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('reads the processing status and retries a document', () => {
    service.getStatus('d1').subscribe();
    http.expectOne({ method: 'GET', url: `${url}/d1/status` }).flush({});

    service.retry('d1').subscribe();
    const retry = http.expectOne({ method: 'POST', url: `${url}/d1/retry` });
    expect(retry.request.body).toEqual({});
    retry.flush({ status: 'pending' }, { status: 202, statusText: 'Accepted' });
  });

  it('explains each error', () => {
    const error = (status: number, message?: string) =>
      new HttpErrorResponse({ status, error: message ? { message } : null });
    expect(service.errorMessage(error(409), 'x')).toContain('no longer in error');
    expect(service.errorMessage(error(403), 'x')).toContain('your own school');
    expect(service.errorMessage(error(404), 'x')).toContain('no longer exists');
    expect(service.errorMessage(error(400, 'cannot retry in a deactivated school'), 'x')).toBe(
      'Cannot retry in a deactivated school'
    );
    expect(service.errorMessage(error(500), 'Fallback')).toBe('Fallback');
  });
});

describe('processing model helpers', () => {
  it('names the steps', () => {
    expect(processingStepLabel('ocr')).toBe('OCR');
    expect(processingStepLabel('text_chunking')).toBe('Text chunking');
    expect(processingStepLabel('chunking_and_embedding')).toBe('Chunking and embedding');
  });

  it('labels job results', () => {
    expect(jobStatusOption('failed').label).toBe('Failed');
    expect(jobStatusOption('in_progress').label).toBe('Running');
    expect(jobStatusOption('unknown').label).toBe('unknown');
  });

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('—');
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(3420)).toBe('3.4 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(formatDuration(120_000)).toBe('2 min');
  });
});
