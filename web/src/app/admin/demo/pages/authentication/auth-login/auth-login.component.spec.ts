import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { environment } from 'src/environments/environment';
import { AuthLoginComponent } from './auth-login.component';

describe('AuthLoginComponent (web portal: email + password only)', () => {
  let component: AuthLoginComponent;
  let fixture: ComponentFixture<AuthLoginComponent>;
  let httpMock: HttpTestingController;
  let router: Router;
  let toastMock: { success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  async function setup() {
    localStorage.clear();
    toastMock = {
      success: vi.fn(),
      error: vi.fn()
    };

    await TestBed.configureTestingModule({
      imports: [AuthLoginComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: GoeyToastService, useValue: toastMock }
      ]
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);

    fixture = TestBed.createComponent(AuthLoginComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('shows the email + password form and no Google sign-in button in English and French', async () => {
    await setup();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#email')).not.toBeNull();
    expect(el.querySelector('#password')).not.toBeNull();
    expect(el.querySelector('#google-signin-btn')).toBeNull();
    expect(el.textContent?.toLowerCase()).not.toContain('google');

    const frBtn = el.querySelector('#lang-switch-fr') as HTMLButtonElement | null;
    frBtn?.click();
    fixture.detectChanges();
    expect(el.querySelector('#google-signin-btn')).toBeNull();
    expect(el.textContent?.toLowerCase()).not.toContain('google');
    expect(el.textContent).toContain('Connexion');
  });

  it('signs an administrator in with email + password, stores the session and redirects to the portal', async () => {
    await setup();

    component.signIn('admin@gmail.com', 'Platform123!');

    const loginReq = httpMock.expectOne(`${environment.apiUrl}/auth/admin/login`);
    expect(loginReq.request.method).toBe('POST');
    expect(loginReq.request.body).toEqual({ email: 'admin@gmail.com', password: 'Platform123!' });
    loginReq.flush({
      accessToken: 'admin-access-jwt',
      refreshToken: 'admin-refresh-token',
      tokenType: 'Bearer',
      expiresIn: 900,
      sessionId: 'sess-123',
      refreshExpiresAt: '2026-12-20T00:00:00.000Z'
    });

    const meReq = httpMock.expectOne(`${environment.apiUrl}/auth/me`);
    expect(meReq.request.headers.get('Authorization')).toBe('Bearer admin-access-jwt');
    meReq.flush({
      id: 'user-admin',
      email: 'admin@gmail.com',
      fullName: 'Platform Admin',
      status: 'ACTIVE',
      role: 'PLATFORM_ADMIN',
      roles: ['PLATFORM_ADMIN'],
      permissions: ['*'],
      schoolIds: [],
      isPlatformAdmin: true,
      assignments: []
    });

    expect(localStorage.getItem('accessToken')).toBe('admin-access-jwt');
    expect(localStorage.getItem('refreshToken')).toBe('admin-refresh-token');
    expect(toastMock.success).toHaveBeenCalled();
    expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/dashboard/default');
    expect(httpMock.match(`${environment.apiUrl}/auth/google`).length).toBe(0);
  });

  it('shows the API error and keeps the user on the page when the credentials are refused', async () => {
    await setup();

    component.signIn('content@demo.test', 'Content123!');

    const loginReq = httpMock.expectOne(`${environment.apiUrl}/auth/admin/login`);
    loginReq.flush(
      { message: 'Invalid email or password' },
      { status: 401, statusText: 'Unauthorized' }
    );

    expect(component.error()).toBe('Invalid email or password');
    expect(toastMock.error).toHaveBeenCalledWith(
      'Authentication Failed',
      expect.objectContaining({ description: 'Invalid email or password' })
    );
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    expect(component.loading()).toBe(false);
  });

  it('blocks double submits while a login request is in flight', async () => {
    await setup();

    component.signIn('admin@gmail.com', 'Platform123!');
    component.signIn('admin@gmail.com', 'Platform123!');

    const loginReq = httpMock.expectOne(`${environment.apiUrl}/auth/admin/login`);
    loginReq.flush(
      { message: 'Invalid email or password' },
      { status: 401, statusText: 'Unauthorized' }
    );
    expect(httpMock.match(`${environment.apiUrl}/auth/admin/login`).length).toBe(0);
  });
});
