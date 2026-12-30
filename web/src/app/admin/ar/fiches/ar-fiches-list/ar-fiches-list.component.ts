import { CommonModule } from '@angular/common';
import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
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

  ngOnInit(): void {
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

  imageUrl(path: string | null): string | null {
    return this.arService.mediaUrl(path);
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

  private errorMessage(err: unknown): string {
    const body = (err as { error?: { message?: unknown } } | null)?.error;
    const message = body && typeof body === 'object' ? body.message : undefined;
    if (Array.isArray(message)) return message.join('. ');
    if (typeof message === 'string' && message.trim()) return message;
    return this.i18n.dict().ar.loadError;
  }
}
