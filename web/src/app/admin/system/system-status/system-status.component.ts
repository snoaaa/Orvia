import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, switchMap } from 'rxjs';
import { I18nService } from '../../core/i18n/i18n.service';
import { CardComponent } from '../../theme/shared/components/card/card.component';
import { PortalSessionService } from '../../identity/services/portal-session.service';
import { SystemStatus } from '../models/system-status.model';
import { SystemStatusService } from '../services/system-status.service';

/**
 * Servers & database (Section 4.5, platform administrators only).
 *
 * Answers "is the platform alive, and how much is in it?" from `GET /system/status`: the API process, the
 * MySQL server and row counts of the main tables. Read-only, with a manual refresh and an optional
 * 30-second auto refresh that stops when the page is left.
 */
@Component({
  selector: 'app-system-status',
  standalone: true,
  imports: [CommonModule, CardComponent],
  templateUrl: './system-status.component.html',
  styleUrls: ['./system-status.component.scss']
})
export class SystemStatusComponent implements OnInit {
  private readonly systemService = inject(SystemStatusService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly status = signal<SystemStatus | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly isRefreshing = signal<boolean>(false);
  readonly errorMessage = signal<string>('');
  readonly autoRefresh = signal<boolean>(true);
  readonly lastUpdated = signal<Date | null>(null);

  /** Only a platform administrator reaches this page; the flag also hides the refresh controls otherwise. */
  readonly isPlatformAdmin = computed<boolean>(() => this.session.isPlatformAdmin());

  readonly serverLive = computed<boolean>(() => this.status()?.server.status === 'ok');
  readonly databaseLive = computed<boolean>(() => this.status()?.database.status === 'ok');

  readonly serverUptime = computed<string>(() => this.formatUptime(this.status()?.server.uptimeSeconds ?? 0));
  readonly databaseUptime = computed<string>(() =>
    this.status()?.database.uptimeSeconds === null
      ? '—'
      : this.formatUptime(this.status()?.database.uptimeSeconds ?? 0)
  );

  /** Heap used as a share of the heap V8 reserved, for the memory bar. */
  readonly heapShare = computed<number>(() => {
    const memory = this.status()?.server.memory;
    if (!memory || memory.heapTotalMb <= 0) return 0;
    return Math.min(100, Math.round((memory.heapUsedMb / memory.heapTotalMb) * 100));
  });

  readonly connectionShare = computed<number>(() => {
    const db = this.status()?.database;
    if (!db || !db.maxConnections || db.connections === null) return 0;
    return Math.min(100, Math.round((db.connections / db.maxConnections) * 100));
  });

  private readonly loadTrigger$ = new Subject<boolean>();
  private timer?: ReturnType<typeof setInterval>;

  constructor() {
    this.loadTrigger$
      .pipe(
        switchMap((first) => {
          first ? this.isLoading.set(true) : this.isRefreshing.set(true);
          this.errorMessage.set('');
          return this.systemService.getStatus().pipe(
            catchError((error) => {
              const message = this.systemService.extractErrorMessage(error);
              this.errorMessage.set(message);
              this.isLoading.set(false);
              this.isRefreshing.set(false);
              if (first) {
                this.toast.error(this.i18n.dict().system.unavailableToast, { description: message });
              }
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((status) => {
        this.status.set(status);
        this.lastUpdated.set(new Date(status.generatedAt));
        this.isLoading.set(false);
        this.isRefreshing.set(false);
      });
  }

  ngOnInit(): void {
    this.load(true);
    this.timer = setInterval(() => {
      if (this.autoRefresh() && !this.isRefreshing()) {
        this.load(false);
      }
    }, 30_000);
    this.destroyRef.onDestroy(() => {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    });
  }

  load(first: boolean): void {
    this.loadTrigger$.next(first);
  }

  refresh(): void {
    this.load(false);
  }

  toggleAutoRefresh(): void {
    this.autoRefresh.update((enabled) => !enabled);
  }

  /** `3661` → `1 h 1 min`; seconds only under a minute. */
  formatUptime(totalSeconds: number): string {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 s';
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor((totalSeconds % 86_400) / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    const seconds = Math.floor(totalSeconds % 60);

    const parts: string[] = [];
    if (days > 0) parts.push(`${days} d`);
    if (hours > 0) parts.push(`${hours} h`);
    if (minutes > 0) parts.push(`${minutes} min`);
    if (parts.length === 0) parts.push(`${seconds} s`);
    return parts.join(' ');
  }

  /** `1.2 MB` style, with the unit the API already used. */
  formatMb(value: number | null): string {
    return value === null || value === undefined ? '—' : this.i18n.t('system.megabytes', { value: value.toLocaleString(this.i18n.dateLocale()) });
  }

  formatNumber(value: number | null): string {
    return value === null || value === undefined ? '—' : value.toLocaleString(this.i18n.dateLocale());
  }

  statusBadgeClass(live: boolean): string {
    return live ? 'bg-success' : 'bg-danger';
  }
}
