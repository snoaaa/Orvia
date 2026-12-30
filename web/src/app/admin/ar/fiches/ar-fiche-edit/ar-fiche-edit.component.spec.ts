import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { of, throwError } from 'rxjs';
import { ArService } from '../../services/ar.service';
import { ArFicheEditComponent } from './ar-fiche-edit.component';

describe('ArFicheEditComponent', () => {
  let component: ArFicheEditComponent;
  let fixture: ComponentFixture<ArFicheEditComponent>;
  let mockArService: any;
  let router: Router;
  let toast: { success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  const savedFiche = {
    id: 'f1',
    spaceId: 's1',
    spaceName: 'Maintenance',
    schoolId: 'sc1',
    schoolName: 'School A',
    title: 'Pump',
    description: 'Water pump',
    status: 'draft' as const,
    markerCode: 'ar-1234567890',
    markerUri: 'orvia://ar/ar-1234567890',
    referenceImageUrl: null,
    stepCount: 1,
    createdById: 'u1',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    steps: [
      {
        id: 'step-1',
        position: 0,
        title: 'Power off',
        instruction: 'Flip main breaker',
        warning: null,
        marker: { x: 0.25, y: 0.5, z: 0, label: 'Breaker' },
        evidenceQuery: null,
        evidenceDocumentId: null,
        evidenceVersionId: null,
        evidencePageOrImageId: null
      }
    ]
  };

  const setup = async (routeId: string | null) => {
    mockArService = {
      listSpaces: vi.fn().mockReturnValue(of({ data: [{ id: 's1', name: 'Maintenance' }] })),
      getFiche: vi.fn().mockReturnValue(of(savedFiche)),
      createFiche: vi.fn().mockReturnValue(of(savedFiche)),
      updateFiche: vi.fn().mockReturnValue(of(savedFiche)),
      deleteFiche: vi.fn().mockReturnValue(of(void 0)),
      uploadReferenceImage: vi.fn().mockReturnValue(of(savedFiche)),
      deleteReferenceImage: vi.fn().mockReturnValue(of(savedFiche)),
      imageBlob: vi.fn().mockReturnValue(null)
    };
    toast = { success: vi.fn(), error: vi.fn() };

    await TestBed.configureTestingModule({
      imports: [ArFicheEditComponent],
      providers: [
        provideRouter([]),
        { provide: ArService, useValue: mockArService },
        { provide: GoeyToastService, useValue: toast },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap(routeId ? { id: routeId } : {}) } }
        }
      ]
    }).compileComponents();

    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture = TestBed.createComponent(ArFicheEditComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  };

  it('keeps cleared marker coordinates as null instead of coercing null to 0', async () => {
    await setup('f1');
    expect(component.steps()[0].markerX).toBe(0.25);

    component.patchMarkerCoord(0, 'markerX', null);
    component.patchMarkerCoord(0, 'markerY', '');
    component.patchMarkerCoord(0, 'markerZ', 0);

    expect(component.steps()[0].markerX).toBeNull();
    expect(component.steps()[0].markerY).toBeNull();
    expect(component.steps()[0].markerZ).toBe(0);

    component.save();
    expect(mockArService.updateFiche).toHaveBeenCalledWith(
      'f1',
      expect.objectContaining({
        steps: [
          expect.objectContaining({
            marker: { z: 0, label: 'Breaker' }
          })
        ]
      })
    );
  });

  it('shows a toast when deleting the reference image fails', async () => {
    await setup('f1');
    mockArService.deleteReferenceImage.mockReturnValue(throwError(() => ({ error: { message: 'Image delete failed' } })));
    component.removeImage();
    expect(component.error()).toBe('Image delete failed');
    expect(toast.error).toHaveBeenCalledWith('Image delete failed');
  });
});
