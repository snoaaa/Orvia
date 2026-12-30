import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { ArIntervention } from '../../models/ar.models';
import { ArService } from '../../services/ar.service';
import { ArInterventionsListComponent } from './ar-interventions-list.component';

describe('ArInterventionsListComponent', () => {
  let component: ArInterventionsListComponent;
  let fixture: ComponentFixture<ArInterventionsListComponent>;
  let mockArService: any;

  const interventionA: ArIntervention = {
    id: 'int-a',
    ficheId: 'f1',
    ficheTitle: 'Pump',
    spaceId: 's1',
    spaceName: 'Maintenance',
    schoolId: 'sc1',
    schoolName: 'School A',
    userId: 'u1',
    userEmail: 'tech@school.edu',
    userFullName: 'Tech One',
    deviceId: 'dev-1',
    status: 'completed',
    confirmedSteps: [{ stepId: 'st1', title: 'Step 1', position: 0, confirmedAt: '2026-12-01T10:05:00Z' }],
    note: 'Done',
    photoUrl: '/ar/interventions/int-a/photo',
    photoAnnotations: [{ x: 0.5, y: 0.5, label: 'Valve' }],
    startedAt: '2026-12-01T10:00:00Z',
    completedAt: '2026-12-01T10:06:00Z',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:06:00Z'
  };

  const interventionB: ArIntervention = {
    ...interventionA,
    id: 'int-b',
    ficheTitle: 'Boiler',
    photoUrl: '/ar/interventions/int-b/photo',
    photoAnnotations: []
  };

  beforeEach(async () => {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    mockArService = {
      listInterventions: vi.fn().mockReturnValue(
        of({ data: [interventionA, interventionB], total: 2, page: 1, limit: 20, totalPages: 1 })
      ),
      imageBlob: vi.fn()
    };

    await TestBed.configureTestingModule({
      imports: [ArInterventionsListComponent],
      providers: [{ provide: ArService, useValue: mockArService }]
    }).compileComponents();

    fixture = TestBed.createComponent(ArInterventionsListComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drops stale photo requests when switching selected interventions rapidly', () => {
    const reqA = new Subject<Blob>();
    const reqB = new Subject<Blob>();
    vi.spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:photo-b')
      .mockReturnValueOnce('blob:photo-a');

    mockArService.imageBlob.mockImplementation((path: string | null) => {
      if (path === interventionA.photoUrl) return reqA.asObservable();
      if (path === interventionB.photoUrl) return reqB.asObservable();
      return null;
    });

    component.select(interventionA);
    component.select(interventionB);

    // Emit B first, then A (stale) after: A must be ignored because switchMap unsubscribed from A
    reqB.next(new Blob(['b']));
    reqB.complete();
    reqA.next(new Blob(['a']));
    reqA.complete();

    expect(component.selected()?.id).toBe('int-b');
    expect(component.photoUrl()).toBe('blob:photo-b');
    expect(component.loadingPhoto()).toBe(false);
  });
});
