import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { ProfileService } from './profile.service';

describe('ProfileService (#394)', () => {
  let service: ProfileService;
  let httpMock: HttpTestingController;
  const apiUrl = environment.apiUrl;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [ProfileService, provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ProfileService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('fetches profile from GET /profile', () => {
    service.getProfile().subscribe();
    const req = httpMock.expectOne(`${apiUrl}/profile`);
    expect(req.request.method).toBe('GET');
    req.flush({ id: 'u1', fullName: 'Admin', email: 'admin@wamdp.platform' });
  });

  it('updates display name via PATCH /profile', () => {
    service.updateProfile({ fullName: '  Jane Doe  ' }).subscribe();
    const req = httpMock.expectOne(`${apiUrl}/profile`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ fullName: 'Jane Doe' });
    req.flush({ id: 'u1', fullName: 'Jane Doe' });
  });

  it('uploads avatar as multipart/form-data via POST /profile/avatar', () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'avatar.png', { type: 'image/png' });
    service.uploadAvatar(file).subscribe();
    const req = httpMock.expectOne(`${apiUrl}/profile/avatar`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body instanceof FormData).toBe(true);
    expect((req.request.body as FormData).get('file')).toBeTruthy();
    req.flush({ avatarUrl: '/profile/avatar?v=123', updatedAt: '2026-12-27T18:00:00Z' });
  });

  it('removes avatar via DELETE /profile/avatar', () => {
    service.removeAvatar().subscribe();
    const req = httpMock.expectOne(`${apiUrl}/profile/avatar`);
    expect(req.request.method).toBe('DELETE');
    req.flush({ avatarUrl: null, updatedAt: '2026-12-27T18:00:00Z' });
  });

  it('revokes another session via DELETE /auth/sessions/:id', () => {
    service.revokeOtherSession('sess-2').subscribe();
    const req = httpMock.expectOne(`${apiUrl}/auth/sessions/sess-2`);
    expect(req.request.method).toBe('DELETE');
    req.flush(null, { status: 204, statusText: 'No Content' });
  });

  it('extracts friendly API errors including 413 payload-too-large', () => {
    const msg413 = service.extractErrorMessage(
      new HttpErrorResponse({ status: 413, statusText: 'Payload Too Large' }),
      'Fallback',
    );
    expect(msg413).toContain('5 MB');

    const msgArray = service.extractErrorMessage(
      new HttpErrorResponse({ status: 400, error: { message: ['Full name too short'] } }),
      'Fallback',
    );
    expect(msgArray).toBe('Full name too short');
  });
});
