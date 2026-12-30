import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { Subject, catchError, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { ArFiche, ArFichePayload, ArFicheStatus, ArStepPayload } from '../../models/ar.models';
import { ArService } from '../../services/ar.service';

interface SpaceOption {
  id: string;
  name: string;
}

interface EditableStep {
  key: string;
  title: string;
  instruction: string;
  warning: string;
  markerX: number | null;
  markerY: number | null;
  markerZ: number | null;
  markerLabel: string;
  evidenceQuery: string;
  evidenceDocumentId: string;
  evidenceVersionId: string;
  evidencePageOrImageId: string;
}

let stepKeyCounter = 0;

/** Create / edit an AR fiche with its reference image, markers and ordered steps (`ar:manage`). */
@Component({
  selector: 'app-ar-fiche-edit',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './ar-fiche-edit.component.html'
})
export class ArFicheEditComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly arService = inject(ArService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly i18n = inject(I18nService);

  readonly ficheId = signal<string | null>(null);
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly uploadingImage = signal(false);
  readonly error = signal('');
  readonly title = signal('');
  readonly description = signal('');
  readonly status = signal<ArFicheStatus>('draft');
  readonly spaceId = signal('');
  readonly spaces = signal<SpaceOption[]>([]);
  readonly steps = signal<EditableStep[]>([]);
  readonly markerCode = signal('');
  readonly markerUri = signal('');
  readonly referenceImageUrl = signal<string | null>(null);
  readonly previewUrl = signal<string | null>(null);
  private readonly loadPreview$ = new Subject<string | null>();

  get isNew(): boolean {
    return this.ficheId() === null;
  }

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => this.revokePreview());
    this.loadPreview$
      .pipe(
        switchMap((path) => {
          this.revokePreview();
          const request = this.arService.imageBlob(path);
          if (!request) return of<Blob | null>(null);
          return request.pipe(catchError(() => of<Blob | null>(null)));
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((blob) => {
        if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          this.previewUrl.set(URL.createObjectURL(blob));
        }
      });

    const id = this.route.snapshot.paramMap.get('id');
    this.loadSpaces(() => {
      if (id) this.loadFiche(id);
      else {
        this.steps.set([this.emptyStep()]);
        this.loading.set(false);
      }
    });
  }

  private loadSpaces(done: () => void): void {
    this.arService.listSpaces().subscribe({
      next: (res) => {
        this.spaces.set(res.data.map((s) => ({ id: s.id, name: s.name })));
        if (!this.spaceId() && res.data.length > 0 && !this.ficheId()) {
          this.spaceId.set(res.data[0].id);
        }
        done();
      },
      error: (err) => {
        this.error.set(this.errorMessage(err));
        done();
      }
    });
  }

  private loadFiche(id: string): void {
    this.loading.set(true);
    this.arService.getFiche(id).subscribe({
      next: (fiche) => {
        this.applyFiche(fiche);
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        this.error.set(this.errorMessage(err));
      }
    });
  }

  private applyFiche(fiche: ArFiche): void {
    this.ficheId.set(fiche.id);
    this.title.set(fiche.title);
    this.description.set(fiche.description ?? '');
    this.status.set(fiche.status === 'published' ? 'published' : 'draft');
    this.spaceId.set(fiche.spaceId);
    this.markerCode.set(fiche.markerCode);
    this.markerUri.set(fiche.markerUri);
    this.referenceImageUrl.set(fiche.referenceImageUrl);
    this.steps.set(
      fiche.steps.map((step) => ({
        key: `s${++stepKeyCounter}`,
        title: step.title,
        instruction: step.instruction ?? '',
        warning: step.warning ?? '',
        markerX: step.marker?.x ?? null,
        markerY: step.marker?.y ?? null,
        markerZ: step.marker?.z ?? null,
        markerLabel: step.marker?.label ?? '',
        evidenceQuery: step.evidenceQuery ?? '',
        evidenceDocumentId: step.evidenceDocumentId ?? '',
        evidenceVersionId: step.evidenceVersionId ?? '',
        evidencePageOrImageId: step.evidencePageOrImageId ?? ''
      }))
    );
    this.loadPreview(fiche.referenceImageUrl);
  }

  private loadPreview(path: string | null): void {
    this.loadPreview$.next(path);
  }

  private revokePreview(): void {
    const url = this.previewUrl();
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
    this.previewUrl.set(null);
  }

  private emptyStep(): EditableStep {
    return {
      key: `s${++stepKeyCounter}`,
      title: '',
      instruction: '',
      warning: '',
      markerX: null,
      markerY: null,
      markerZ: null,
      markerLabel: '',
      evidenceQuery: '',
      evidenceDocumentId: '',
      evidenceVersionId: '',
      evidencePageOrImageId: ''
    };
  }

  addStep(): void {
    this.steps.update((steps) => [...steps, this.emptyStep()]);
  }

  stepHeading(index: number): string {
    return this.i18n.dict().ar.stepNumber.replace('{n}', String(index + 1));
  }

  removeStep(index: number): void {
    this.steps.update((steps) => steps.filter((_, i) => i !== index));
  }

  moveStep(index: number, delta: -1 | 1): void {
    const target = index + delta;
    this.steps.update((steps) => {
      if (target < 0 || target >= steps.length) return steps;
      const next = [...steps];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  patchStep(index: number, patch: Partial<EditableStep>): void {
    this.steps.update((steps) => steps.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  }

  patchMarkerCoord(index: number, field: 'markerX' | 'markerY' | 'markerZ', value: unknown): void {
    if (value === null || value === undefined || value === '') {
      this.patchStep(index, { [field]: null });
      return;
    }
    const parsed = Number(value);
    this.patchStep(index, { [field]: Number.isFinite(parsed) ? parsed : null });
  }

  save(): void {
    if (this.saving()) return;
    const t = this.i18n.dict().ar;
    const title = this.title().trim();
    const spaceId = this.spaceId();
    if (!title || !spaceId) {
      this.error.set(t.requiredFields);
      return;
    }
    const stepsPayload: ArStepPayload[] = [];
    for (const step of this.steps()) {
      const stepTitle = step.title.trim();
      if (!stepTitle) {
        this.error.set(t.stepTitleRequired);
        return;
      }
      const payload: ArStepPayload = {
        title: stepTitle,
        instruction: step.instruction.trim() || undefined,
        warning: step.warning.trim() || undefined,
        evidenceQuery: step.evidenceQuery.trim() || undefined,
        evidenceDocumentId: step.evidenceDocumentId.trim() || undefined,
        evidenceVersionId: step.evidenceVersionId.trim() || undefined,
        evidencePageOrImageId: step.evidencePageOrImageId.trim() || undefined
      };
      const marker: Record<string, unknown> = {};
      if (typeof step.markerX === 'number' && Number.isFinite(step.markerX)) marker['x'] = step.markerX;
      if (typeof step.markerY === 'number' && Number.isFinite(step.markerY)) marker['y'] = step.markerY;
      if (typeof step.markerZ === 'number' && Number.isFinite(step.markerZ)) marker['z'] = step.markerZ;
      if (step.markerLabel.trim()) marker['label'] = step.markerLabel.trim();
      if (Object.keys(marker).length > 0) payload.marker = marker;
      stepsPayload.push(payload);
    }
    const payload: ArFichePayload = {
      spaceId,
      title,
      description: this.description().trim(),
      status: this.status(),
      steps: stepsPayload
    };

    this.saving.set(true);
    this.error.set('');
    const request = this.isNew
      ? this.arService.createFiche(payload)
      : this.arService.updateFiche(this.ficheId() as string, payload);
    request.subscribe({
      next: (fiche) => {
        this.saving.set(false);
        this.toast.success(t.saved);
        if (this.isNew) {
          this.applyFiche(fiche);
          void this.router.navigate(['/admin/ar/fiches', fiche.id], { replaceUrl: true });
        } else {
          this.applyFiche(fiche);
        }
      },
      error: (err) => {
        this.saving.set(false);
        this.error.set(this.errorMessage(err));
        this.toast.error(this.errorMessage(err));
      }
    });
  }

  onImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (input) input.value = '';
    const id = this.ficheId();
    if (!file || !id || this.uploadingImage()) return;
    const t = this.i18n.dict().ar;
    this.uploadingImage.set(true);
    this.error.set('');
    this.arService.uploadReferenceImage(id, file).subscribe({
      next: (fiche) => {
        this.uploadingImage.set(false);
        this.referenceImageUrl.set(fiche.referenceImageUrl);
        this.loadPreview(fiche.referenceImageUrl);
        this.toast.success(t.imageSaved);
      },
      error: (err) => {
        this.uploadingImage.set(false);
        this.error.set(this.errorMessage(err));
        this.toast.error(this.errorMessage(err));
      }
    });
  }

  removeImage(): void {
    const id = this.ficheId();
    if (!id || this.uploadingImage()) return;
    this.uploadingImage.set(true);
    this.error.set('');
    this.arService.deleteReferenceImage(id).subscribe({
      next: (fiche) => {
        this.uploadingImage.set(false);
        this.referenceImageUrl.set(fiche.referenceImageUrl);
        this.loadPreview(null);
      },
      error: (err) => {
        this.uploadingImage.set(false);
        this.error.set(this.errorMessage(err));
        this.toast.error(this.errorMessage(err));
      }
    });
  }

  deleteFiche(): void {
    const id = this.ficheId();
    if (!id) return;
    const t = this.i18n.dict().ar;
    if (typeof window !== 'undefined' && !window.confirm(this.i18n.format(t.confirmDelete, { title: this.title() }))) {
      return;
    }
    this.arService.deleteFiche(id).subscribe({
      next: () => {
        this.toast.success(t.deleted);
        void this.router.navigateByUrl('/admin/ar/fiches');
      },
      error: (err) => {
        this.error.set(this.errorMessage(err));
        this.toast.error(this.errorMessage(err));
      }
    });
  }

  private errorMessage(err: unknown): string {
    const body = (err as { error?: { message?: unknown } } | null)?.error;
    const message = body && typeof body === 'object' ? body.message : undefined;
    if (Array.isArray(message)) return message.join('. ');
    if (typeof message === 'string' && message.trim()) return message;
    return this.i18n.dict().ar.saveError;
  }
}
