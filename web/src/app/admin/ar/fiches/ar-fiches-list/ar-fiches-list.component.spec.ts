import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { of, throwError } from 'rxjs';
import { ArFicheSummary } from '../../models/ar.models';
import { ArService } from '../../services/ar.service';
import { ArFichesListComponent } from './ar-fiches-list.component';

describe('ArFichesListComponent', () => {
  let component: ArFichesListComponent;
  let fixture: ComponentFixture<ArFichesListComponent>;
  let mockArService: any;
  let toast: { success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  const fiches: ArFicheSummary[] = [
    {
      id: 'f1',
      spaceId: 's1',
      spaceName: 'Maintenance',
      schoolId: 'sc1',
      schoolName: 'School A',
      title: 'Water Pump',
      description: 'Main pump',
      status: 'published',
      markerCode: 'ar-1234567890',
      markerUri: 'orvia://ar/ar-1234567890',
      referenceImageUrl: '/ar/fiches/f1/reference-image',
      stepCount: 2,
      updatedAt: '2026-12-01T10:00:00Z'
    },
    {
      id: 'f2',
      spaceId: 's1',
      spaceName: 'Maintenance',
      schoolId: 'sc1',
      schoolName: 'School A',
      title: 'Air Valve',
      description: '',
      status: 'draft',
      markerCode: 'ar-0987654321',
      markerUri: 'orvia://ar/ar-0987654321',
      referenceImageUrl: null,
      stepCount: 1,
      updatedAt: '2026-12-02T10:00:00Z'
    }
  ];

  beforeEach(async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:thumb-f1');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    mockArService = {
      listFiches: vi.fn().mockReturnValue(of({ data: fiches, total: 2, page: 1, limit: 20, totalPages: 1 })),
      deleteFiche: vi.fn().mockReturnValue(of(void 0)),
      imageBlob: vi.fn().mockImplementation((path: string | null) =>
        path ? of(new Blob(['img'], { type: 'image/png' })) : null
      )
    };
    toast = { success: vi.fn(), error: vi.fn() };

    await TestBed.configureTestingModule({
      imports: [ArFichesListComponent],
      providers: [
        provideRouter([]),
        { provide: ArService, useValue: mockArService },
        { provide: GoeyToastService, useValue: toast }
      ]
    }).compileComponents();

    fixture = TestBed.createComponent(ArFichesListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads protected thumbnail blobs instead of bare unauthenticated URLs', () => {
    expect(mockArService.imageBlob).toHaveBeenCalledWith('/ar/fiches/f1/reference-image');
    expect(component.thumbnailUrl(fiches[0])).toBe('blob:thumb-f1');
    expect(component.thumbnailUrl(fiches[1])).toBeNull();
    const img = fixture.nativeElement.querySelector('#ar-fiches-table img') as HTMLImageElement | null;
    expect(img?.getAttribute('src')).toBe('blob:thumb-f1');
  });

  it('revokes thumbnail blob URLs when destroyed and surfaces delete errors', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mockArService.deleteFiche.mockReturnValue(throwError(() => ({ error: { message: 'Delete forbidden' } })));
    component.remove(fiches[0]);
    expect(toast.error).toHaveBeenCalledWith('Delete forbidden');

    fixture.destroy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:thumb-f1');
  });
});
