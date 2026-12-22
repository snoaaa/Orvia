import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { pageLabel, reportReasonLabel } from '../models/monitoring.model';
import { ConversationMonitoringService } from './conversation-monitoring.service';

describe('ConversationMonitoringService', () => {
  let service: ConversationMonitoringService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/conversations`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [ConversationMonitoringService, provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(ConversationMonitoringService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lists conversations with every filter', () => {
    service
      .getConversations({
        page: 2,
        limit: 25,
        schoolId: 'school-a',
        user: ' dupont ',
        from: '2026-11-01',
        to: '2026-11-30',
        reported: true
      })
      .subscribe();
    const req = http.expectOne((r) => r.url === `${url}/monitoring`);
    expect(req.request.params.keys().sort()).toEqual([
      'from',
      'limit',
      'page',
      'reported',
      'schoolId',
      'to',
      'user'
    ]);
    expect(req.request.params.get('user')).toBe('dupont');
    expect(req.request.params.get('reported')).toBe('true');
    req.flush({ data: [], total: 0, page: 2, limit: 25 });
  });

  it('leaves out empty filters', () => {
    service.getConversations({ page: 1, limit: 10, user: '  ' }).subscribe();
    const req = http.expectOne((r) => r.url === `${url}/monitoring`);
    expect(req.request.params.keys().sort()).toEqual(['limit', 'page']);
    req.flush({ data: [], total: 0, page: 1, limit: 10 });
  });

  it('gets a conversation and the reports', () => {
    service.getConversation('c1').subscribe();
    http.expectOne({ method: 'GET', url: `${url}/monitoring/c1` }).flush({});

    service.getReports({ page: 1, limit: 10, reason: 'incorrect_citation' }).subscribe();
    const req = http.expectOne((r) => r.url === `${url}/reports`);
    expect(req.request.params.get('reason')).toBe('incorrect_citation');
    req.flush({ data: [], total: 0, page: 1, limit: 10 });
  });

  it('explains errors', () => {
    const error = (status: number) => new HttpErrorResponse({ status });
    expect(service.errorMessage(error(403), 'x')).toContain('platform and school admins');
    expect(service.errorMessage(error(404), 'x')).toContain('another school');
    expect(service.errorMessage(error(500), 'Fallback')).toBe('Fallback');
  });

  it('labels reasons and pages', () => {
    expect(reportReasonLabel('incorrect_citation')).toBe('Wrong citation');
    expect(reportReasonLabel('unknown')).toBe('unknown');
    expect(pageLabel('page_14')).toBe('Page 14');
    expect(pageLabel('img_3')).toBe('img_3');
  });
});
