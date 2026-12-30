import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, catchError, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { ArIntervention, ArInterventionStatus } from '../../models/ar.models';
import { ArService } from '../../services/ar.service';

/** AR field interventions (spec §8.1): history, confirmed steps, notes and annotated photos (`ar:manage`). */
@Component({
  selector: 'app-ar-interventions-list',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './ar-interventions-list.component.html',
  styles: ['.ar-photo-annotation { transform: translate(-50%, -50%); }']
})
export class ArInterventionsListComponent implements OnInit {
  private readonly arService = inject(ArService);
  private readonly destroyRef = inject(DestroyRef);
  readonly i18n = inject(I18nService);

  readonly items = signal<ArIntervention[]>([]);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly totalPages = signal(1);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly status = signal<'' | ArInterventionStatus>('');
  readonly selected = signal<ArIntervention | null>(null);
  readonly photoUrl = signal<string | null>(null);
  readonly loadingPhoto = signal(false);

  private readonly loadPhoto$ = new Subject<string | null>();

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => this.revokePhoto());
    this.loadPhoto$
      .pipe(
        switchMap((path) => {
          this.revokePhoto();
          const request = this.arService.imageBlob(path);
          if (!request) {
            this.loadingPhoto.set(false);
            return of<Blob | null>(null);
          }
          this.loadingPhoto.set(true);
          return request.pipe(catchError(() => of<Blob | null>(null)));
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((blob) => {
        this.loadingPhoto.set(false);
        if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          this.photoUrl.set(URL.createObjectURL(blob));
        }
      });
    this.load();
  }

  load(page = this.page()): void {
    this.loading.set(true);
    this.error.set('');
    this.arService.listInterventions({ status: this.status() || undefined, page, limit: 20 }).subscribe({
      next: (res) => {
        this.items.set(res.data);
        this.total.set(res.total);
        this.page.set(res.page);
        this.totalPages.set(Math.max(1, res.totalPages));
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        this.error.set(this.errorMessage(err));
      }
    });
  }

  applyFilters(): void {
    this.load(1);
  }

  previousPage(): void {
    if (this.page() > 1) this.load(this.page() - 1);
  }

  nextPage(): void {
    if (this.page() < this.totalPages()) this.load(this.page() + 1);
  }

  select(item: ArIntervention): void {
    this.selected.set(item);
    this.loadPhoto(item.photoUrl);
  }

  closeDetail(): void {
    this.selected.set(null);
    this.loadPhoto(null);
  }

  private loadPhoto(path: string | null): void {
    this.loadPhoto$.next(path);
  }

  private revokePhoto(): void {
    const url = this.photoUrl();
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
    this.photoUrl.set(null);
  }

  pageSummary(): string {
    return this.i18n
      .dict()
      .ar.pageOf.replace('{page}', String(this.page()))
      .replace('{pages}', String(this.totalPages()))
      .replace('{total}', String(this.total()));
  }

  statusLabel(status: string): string {
    const t = this.i18n.dict().ar;
    if (status === 'completed') return t.interventionCompleted;
    if (status === 'aborted') return t.interventionAborted;
    return t.interventionInProgress;
  }

  annotationLeft(x: number): string {
    return `${Math.min(100, Math.max(0, x * 100))}%`;
  }

  annotationTop(y: number): string {
    return `${Math.min(100, Math.max(0, y * 100))}%`;
  }

  private errorMessage(err: unknown): string {
    const body = (err as { error?: { message?: unknown } } | null)?.error;
    const message = body && typeof body === 'object' ? body.message : undefined;
    if (Array.isArray(message)) return message.join('. ');
    if (typeof message === 'string' && message.trim()) return message;
    return this.i18n.dict().ar.loadError;
  }
}
