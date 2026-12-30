import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { ArService } from './ar.service';

describe('ArService', () => {
  let service: ArService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [ArService, provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(ArService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('lists fiches with defined filter parameters only', () => {
    service.listFiches({ q: 'pump', status: 'published', page: 2, limit: 20 }).subscribe();
    const req = httpMock.expectOne((r) => r.url === `${environment.apiUrl}/ar/fiches`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('q')).toBe('pump');
    expect(req.request.params.get('status')).toBe('published');
    expect(req.request.params.get('page')).toBe('2');
    req.flush({ data: [], total: 0, page: 2, limit: 20, totalPages: 1 });
  });

  it('resolves mediaUrl and requests protected images as blobs', () => {
    expect(service.mediaUrl(null)).toBeNull();
    expect(service.mediaUrl('/ar/fiches/f1/reference-image')).toBe(`${environment.apiUrl}/ar/fiches/f1/reference-image`);
    expect(service.mediaUrl('https://cdn.example/img.png')).toBe('https://cdn.example/img.png');
    expect(service.imageBlob(undefined)).toBeNull();

    service.imageBlob('/ar/interventions/i1/photo')!.subscribe((blob) => {
      expect(blob.size).toBeGreaterThan(0);
    });
    const req = httpMock.expectOne(`${environment.apiUrl}/ar/interventions/i1/photo`);
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['png'], { type: 'image/png' }));
  });

  it('uploads and deletes reference images and updates fiches', () => {
    const file = new File(['abc'], 'pump.png', { type: 'image/png' });
    service.uploadReferenceImage('f1', file).subscribe();
    const up = httpMock.expectOne(`${environment.apiUrl}/ar/fiches/f1/reference-image`);
    expect(up.request.method).toBe('POST');
    expect(up.request.body instanceof FormData).toBe(true);
    up.flush({ id: 'f1' });

    service.deleteReferenceImage('f1').subscribe();
    const del = httpMock.expectOne(`${environment.apiUrl}/ar/fiches/f1/reference-image`);
    expect(del.request.method).toBe('DELETE');
    del.flush({ id: 'f1', referenceImageUrl: null });
  });
});
