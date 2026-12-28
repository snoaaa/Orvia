import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ProfileService } from 'src/app/admin/identity/profile/services/profile.service';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';
import { NavRightComponent } from './nav-right.component';

describe('NavRightComponent (#394)', () => {
  let component: NavRightComponent;
  let fixture: ComponentFixture<NavRightComponent>;
  let session: PortalSessionService;
  let router: Router;
  let mockProfileService: {
    updateProfile: ReturnType<typeof vi.fn>;
    uploadAvatar: ReturnType<typeof vi.fn>;
    removeAvatar: ReturnType<typeof vi.fn>;
    extractErrorMessage: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    localStorage.clear();
    mockProfileService = {
      updateProfile: vi.fn().mockImplementation(({ fullName }: { fullName: string }) =>
        of({
          id: 'u-1',
          email: 'admin@school.edu',
          fullName,
          avatarUrl: session.user()?.avatarUrl ?? null,
          updatedAt: '2026-12-27T21:00:00.000Z',
        }),
      ),
      uploadAvatar: vi.fn().mockReturnValue(
        of({
          avatarUrl: '/profile/avatar?v=nav1',
          updatedAt: '2026-12-27T21:01:00.000Z',
        }),
      ),
      removeAvatar: vi.fn().mockReturnValue(
        of({
          avatarUrl: null,
          updatedAt: '2026-12-27T21:02:00.000Z',
        }),
      ),
      extractErrorMessage: vi.fn().mockImplementation((_e: unknown, fallback: string) => fallback),
    };

    await TestBed.configureTestingModule({
      imports: [NavRightComponent],
      providers: [
        PortalSessionService,
        { provide: ProfileService, useValue: mockProfileService },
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

  it('displays name, role badge, initials/avatar, and a logout action (no placeholder Setting tabs)', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Abraham Noumsi');
    expect(el.textContent).toContain('School Admin');
    expect(el.querySelector('#nav-logout-btn')?.textContent).toContain('Log out');
    expect(el.textContent).not.toContain('Privacy Center');
    expect(el.textContent).not.toContain('Support');

    expect(el.querySelector('.user-avatar-initials')?.textContent?.trim()).toBe('AN');
    expect(el.querySelector('img.user-avatar')).toBeNull();

    session.avatarObjectUrl.set('blob:http://localhost/avatar-1');
    fixture.detectChanges();

    const imgs = el.querySelectorAll('img.user-avatar');
    expect(imgs.length).toBe(2);
    expect((imgs[0] as HTMLImageElement).src).toBe('blob:http://localhost/avatar-1');
  });

  it('edits display name directly inside the top-right menu and syncs the navbar', () => {
    component.nameForm.controls.fullName.setValue('Kelimbom Nguma');
    component.nameForm.markAsDirty();
    component.saveName();
    fixture.detectChanges();

    expect(mockProfileService.updateProfile).toHaveBeenCalledWith({ fullName: 'Kelimbom Nguma' });
    expect(session.user()?.fullName).toBe('Kelimbom Nguma');
    expect(component.nameSuccess()).toContain('updated');
  });

  it('validates, uploads, and removes the profile picture directly from the top-right menu', () => {
    const badFile = new File(['<svg></svg>'], 'bad.svg', { type: 'image/svg+xml' });
    component.onAvatarSelected({ target: { files: [badFile], value: 'bad.svg' } } as any);
    expect(mockProfileService.uploadAvatar).not.toHaveBeenCalled();
    expect(component.avatarError()).toContain('Unsupported image format');

    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'me.png', {
      type: 'image/png',
    });
    component.onAvatarSelected({ target: { files: [png], value: 'me.png' } } as any);
    expect(mockProfileService.uploadAvatar).toHaveBeenCalledWith(png);
    expect(session.user()?.avatarUrl).toBe('/profile/avatar?v=nav1');

    component.removeAvatar();
    expect(mockProfileService.removeAvatar).toHaveBeenCalled();
    expect(session.user()?.avatarUrl).toBeNull();

    mockProfileService.uploadAvatar.mockReturnValueOnce(throwError(() => new Error('fail')));
    component.onAvatarSelected({ target: { files: [png], value: 'me.png' } } as any);
    expect(component.avatarError()).toContain('Could not upload profile picture');
  });

  it('navigates to /admin/profile when View Profile is clicked', () => {
    const navigateSpy = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    component.openViewProfile();
    expect(navigateSpy).toHaveBeenCalledWith('/admin/profile');
  });

  it('logs out through the session service and navigates to /admin/login', () => {
    const logoutSpy = vi.spyOn(session, 'logOut').mockReturnValue(of(undefined));
    const navigateSpy = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    const btn = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      '#nav-logout-btn',
    );
    expect(btn).not.toBeNull();
    btn!.click();
    expect(logoutSpy).toHaveBeenCalled();
    expect(navigateSpy).toHaveBeenCalledWith('/admin/login');
  });
});
