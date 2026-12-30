import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { Observable, Subject, catchError, forkJoin, map, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { ArFicheSummary } from '../../models/ar.models';
import { ArService } from '../../services/ar.service';

/** AR fiches list (`ar:manage`, spec §8): equipment/zone fiches with their marker and publication state. */
@Component({
  selector: 'app-ar-fiches-list',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './ar-fiches-list.component.html'
})
export class ArFichesListComponent implements OnInit {
  private readonly arService = inject(ArService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly i18n = inject(I18nService);

  readonly items = signal<ArFicheSummary[]>([]);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly totalPages = signal(1);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly query = signal('');
  readonly status = signal<'' | 'draft' | 'published'>('');
  readonly deletingId = signal<string | null>(null);
  readonly thumbnailUrls = signal<Record<string, string>>({});

  private readonly loadThumbnails$ = new Subject<ArFicheSummary[]>();

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => this.revokeThumbnails());
    this.loadThumbnails$
      .pipe(
        switchMap((items) => {
          this.revokeThumbnails();
          const requests: Record<string, Observable<Blob | null>> = {};
          for (const item of items) {
            const req = this.arService.imageBlob(item.referenceImageUrl);
            if (req) {
              requests[item.id] = req.pipe(catchError(() => of(null)));
            }
          }
          const keys = Object.keys(requests);
          if (keys.length === 0) return of({} as Record<string, string>);
          return forkJoin(requests).pipe(
            map((blobs) => {
              const urls: Record<string, string> = {};
              if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                for (const [id, blob] of Object.entries(blobs)) {
                  if (blob) urls[id] = URL.createObjectURL(blob);
                }
              }
              return urls;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((urls) => this.thumbnailUrls.set(urls));

    this.load();
  }

  load(page = this.page()): void {
    this.loading.set(true);
    this.error.set('');
    this.arService
      .listFiches({
        q: this.query().trim() || undefined,
        status: this.status() || undefined,
        page,
        limit: 20
      })
      .subscribe({
        next: (res) => {
          this.items.set(res.data);
          this.total.set(res.total);
          this.page.set(res.page);
          this.totalPages.set(Math.max(1, res.totalPages));
          this.loading.set(false);
          this.loadThumbnails$.next(res.data);
        },
        error: (err) => {
          this.loading.set(false);
          this.revokeThumbnails();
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

  thumbnailUrl(item: ArFicheSummary): string | null {
    return this.thumbnailUrls()[item.id] ?? null;
  }

  pageSummary(): string {
    return this.i18n
      .dict()
      .ar.pageOf.replace('{page}', String(this.page()))
      .replace('{pages}', String(this.totalPages()))
      .replace('{total}', String(this.total()));
  }

  remove(item: ArFicheSummary): void {
    if (this.deletingId()) return;
    const t = this.i18n.dict().ar;
    if (typeof window !== 'undefined' && !window.confirm(this.i18n.format(t.confirmDelete, { title: item.title }))) {
      return;
    }
    this.deletingId.set(item.id);
    this.arService.deleteFiche(item.id).subscribe({
      next: () => {
        this.deletingId.set(null);
        this.toast.success(t.deleted);
        this.load();
      },
      error: (err) => {
        this.deletingId.set(null);
        this.error.set(this.errorMessage(err));
        this.toast.error(this.errorMessage(err));
      }
    });
  }

  private revokeThumbnails(): void {
    const current = this.thumbnailUrls();
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of Object.values(current)) {
        URL.revokeObjectURL(url);
      }
    }
    this.thumbnailUrls.set({});
  }

  private errorMessage(err: unknown): string {
    const body = (err as { error?: { message?: unknown } } | null)?.error;
    const message = body && typeof body === 'object' ? body.message : undefined;
    if (Array.isArray(message)) return message.join('. ');
    if (typeof message === 'string' && message.trim()) return message;
    return this.i18n.dict().ar.loadError;
  }
}
