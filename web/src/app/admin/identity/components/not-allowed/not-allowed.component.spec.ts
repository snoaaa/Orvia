import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { PortalSessionService } from '../../services/portal-session.service';
import { NotAllowedComponent } from './not-allowed.component';

describe('NotAllowedComponent (#277)', () => {
  let fixture: ComponentFixture<NotAllowedComponent>;
  let permissions: string[];
  let landingUrl: string;
  let blocked: string | null;

  const create = (): HTMLElement => {
    fixture = TestBed.createComponent(NotAllowedComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  beforeEach(() => {
    permissions = ['documents:manage', 'groups:read'];
    landingUrl = '/admin/spaces';
    blocked = '/admin/users';

    TestBed.configureTestingModule({
      imports: [NotAllowedComponent],
      providers: [
        provideRouter([]),
        {
          provide: PortalSessionService,
          useValue: {
            activePermissions: () => permissions,
            defaultLandingUrl: () => landingUrl
          }
        },
        {
          provide: ActivatedRoute,
          useValue: {
            get snapshot() {
              return { queryParamMap: convertToParamMap(blocked ? { blocked } : {}) };
            }
          }
        }
      ]
    });
  });

  afterEach(() => {
    fixture?.destroy();
  });

  it('tells limited document staff which pages they can open and links back to Spaces', () => {
    const el = create();
    expect(el.textContent).toContain('/admin/users');
    const note = el.querySelector('#document-staff-scope');
    expect(note?.textContent).toContain('Spaces, Documents and Search');
    const link = el.querySelector('a.btn-primary');
    expect(link?.textContent).toContain('Return to Spaces');
  });

  it('hides the document-staff explanation for school or platform admins', () => {
    permissions = ['documents:manage', 'users:read'];
    landingUrl = '/admin/dashboard/default';
    blocked = null;

    const el = create();
    expect(el.querySelector('#document-staff-scope')).toBeNull();
    expect(el.textContent).toContain('this section of the portal');
    expect(el.querySelector('a.btn-primary')?.textContent).toContain('Return to Dashboard');
  });
});
