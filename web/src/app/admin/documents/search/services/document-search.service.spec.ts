import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { SearchQuery } from '../models/search.model';
import { DocumentSearchService } from './document-search.service';

const EMPTY_QUERY: SearchQuery = {
  q: 'algebra',
  spaceId: '',
  type: '',
  language: '',
  from: '',
  to: '',
  page: 1
};
const httpError = (status: number, message?: unknown) =>
  new HttpErrorResponse({ status, error: { message } });

describe('DocumentSearchService (#282)', () => {
  let service: DocumentSearchService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(DocumentSearchService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('sends the words and only the chosen filters', () => {
    service.search({ ...EMPTY_QUERY, q: ' algebra ' }).subscribe();
    const plain = http.expectOne((r) => r.url === `${environment.apiUrl}/search`);
    expect(plain.request.params.toString()).toBe('q=algebra&page=1');

    service
      .search({
        q: 'algebra',
        spaceId: 'sp1',
        type: 'pdf',
        language: 'fr',
        from: '2026-09-01',
        to: '2026-12-01',
        page: 3
      })
      .subscribe();
    const filtered = http.expectOne((r) => r.url === `${environment.apiUrl}/search`);
    expect(filtered.request.params.toString()).toBe(
      'q=algebra&page=3&spaceId=sp1&type=pdf&language=fr&from=2026-09-01&to=2026-12-01'
    );
  });

  it('fetches the version the passage was read in', () => {
    service.getFile('d1', 'v2').subscribe();
    const req = http.expectOne(`${environment.apiUrl}/documents/d1/versions/v2/stream`);
    expect(req.request.responseType).toBe('blob');
  });

  it('explains failures', () => {
    expect(service.searchError(httpError(0))).toContain('Unable to reach');
    expect(service.searchError(httpError(400, ['from must be a date']))).toBe(
      'From must be a date'
    );
    expect(service.searchError(httpError(403))).toContain('not allowed');
    expect(service.searchError(httpError(429))).toContain('Too many');
    expect(service.searchError(httpError(503))).toContain('not available');
    expect(service.searchError(httpError(504))).toContain('not available');
    expect(service.searchError(httpError(500))).toBe('The search failed. Try again.');
    expect(service.openError(httpError(404))).toContain('no longer available');
    expect(service.openError(httpError(500))).toBe('The file could not be loaded.');
  });
});
