import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';
import { NavRightComponent } from './nav-right.component';

describe('NavRightComponent (#394)', () => {
  let component: NavRightComponent;
  let fixture: ComponentFixture<NavRightComponent>;
  let session: PortalSessionService;
  let router: Router;

  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [NavRightComponent],
      providers: [
        PortalSessionService,
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    }).compileComponents();

    session = TestBed.inject(PortalSessionService);
    router = TestBed.inject(Router);
    session.user.set({
      id: 'u-1',
      email: 'admin@school.edu',
      fullName: 'Abraham Noumsi',
      status: 'ACTIVE',
      role: 'SCHOOL_ADMIN',
      roles: ['SCHOOL_ADMIN'],
      permissions: ['users:read'],
      schoolIds: ['school-1'],
      schools: [{ id: 'school-1', name: 'Saint Jean' }],
      isPlatformAdmin: false,
      assignments: [],
    });

    fixture = TestBed.createComponent(NavRightComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('shows initials fallback when no avatar image is loaded and switches to image when avatarObjectUrl is set', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.user-avatar-initials')?.textContent?.trim()).toBe('AN');
    expect(el.querySelector('img.user-avatar')).toBeNull();

    session.avatarObjectUrl.set('blob:http://localhost/avatar-1');
    fixture.detectChanges();

    const imgs = el.querySelectorAll('img.user-avatar');
    expect(imgs.length).toBe(2);
    expect((imgs[0] as HTMLImageElement).src).toBe('blob:http://localhost/avatar-1');
  });

  it('navigates to /admin/profile when View Profile is clicked', () => {
    const navigateSpy = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    component.onProfileTaskClick('profile');
    expect(navigateSpy).toHaveBeenCalledWith('/admin/profile');
  });
});
