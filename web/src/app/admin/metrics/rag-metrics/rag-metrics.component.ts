import { CommonModule } from '@angular/common';
import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { ApexOptions, ApexXAxis, NgApexchartsModule } from 'ng-apexcharts';
import { EMPTY, Subject, catchError, switchMap } from 'rxjs';
import { SchoolOption } from '../../documents/spaces/models/space.model';
import { SpaceManagementService } from '../../documents/spaces/services/space-management.service';
import { PortalSessionService } from '../../identity/services/portal-session.service';
import { I18nService } from '../../core/i18n/i18n.service';
import {
  RagMetricsService,
  RagRange,
  RagSummary,
  RagSummaryPoint,
  bucketLabel,
  formatLatency,
  formatRate
} from './rag-metrics.service';

/** Colours of the charts: the dashboard's slate primary, and red for errors. */
const PRIMARY = '#475569';
const DANGER = '#dc2626';

/**
 * "Chat assistant" section of the dashboard (#130, spec §4.5, §5.1): requests, latency, error rate and reported
 * answers over a period, with a school filter for platform admins. Shown to `metrics:view` holders (platform and
 * school admins); the API scopes the numbers.
 */
@Component({
  selector: 'app-rag-metrics',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, NgApexchartsModule],
  templateUrl: './rag-metrics.component.html',
  styleUrls: ['./rag-metrics.component.scss']
})
export class RagMetricsComponent {
  private readonly metricsService = inject(RagMetricsService);
  private readonly spaceService = inject(SpaceManagementService);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly rangeOptions = computed(() => {
    const m = this.i18n.dict().metrics;
    return [
      { value: '7d' as RagRange, label: m.range7d },
      { value: '30d' as RagRange, label: m.range30d },
      { value: '12m' as RagRange, label: m.range12m }
    ];
  });
  readonly latency = (ms: number | null) => formatLatency(ms, this.i18n.locale());
  readonly rate = (value: number | null) => formatRate(value, this.i18n.locale());

  readonly range = signal<RagRange>('7d');
  readonly schoolId = signal('');
  readonly schools = signal<SchoolOption[]>([]);

  readonly summary = signal<RagSummary | null>(null);
  readonly isLoading = signal(true);
  readonly errorMessage = signal('');

  /** Nothing recorded in the period (and scope). */
  readonly isEmpty = computed(() => {
    const s = this.summary();
    return !!s && s.totals.requests === 0 && s.totals.reports === 0;
  });

  readonly requestsChart = computed<Partial<ApexOptions>>(() => {
    const series = this.summary()?.series ?? [];
    const m = this.i18n.dict().metrics;
    return {
      ...baseChart('bar', m.noDataChart),
      colors: [PRIMARY, DANGER],
      series: [
        { name: m.seriesRequests, data: series.map((p) => p.requests) },
        { name: m.seriesErrors, data: series.map((p) => p.errors) }
      ],
      xaxis: xAxis(series, this.i18n.dateLocale()),
      yaxis: {
        min: 0,
        forceNiceScale: true,
        labels: { formatter: (v: number) => `${Math.round(v)}` }
      },
      plotOptions: { bar: { columnWidth: '55%', borderRadius: 3 } }
    };
  });

  readonly latencyChart = computed<Partial<ApexOptions>>(() => {
    const series = this.summary()?.series ?? [];
    const m = this.i18n.dict().metrics;
    return {
      ...baseChart('line', m.noDataChart),
      colors: [PRIMARY],
      stroke: { curve: 'smooth', width: 2 },
      // Visible markers: a day between two empty days is a single point, not a line.
      markers: { size: 5, strokeWidth: 0, hover: { size: 7 } },
      // Days without requests have no latency: a gap, not a zero.
      series: [{ name: m.seriesLatency, data: series.map((p) => p.avgLatencyMs) }],
      xaxis: xAxis(series, this.i18n.dateLocale()),
      yaxis: { min: 0, labels: { formatter: (v: number) => this.latency(v) } },
      tooltip: { y: { formatter: (v: number) => this.latency(v) } }
    };
  });

  private readonly load$ = new Subject<void>();

  constructor() {
    // switchMap keeps only the answer of the latest period or school; errors are handled per request.
    this.load$
      .pipe(
        switchMap(() =>
          this.metricsService.getSummary(this.range(), this.schoolId() || undefined).pipe(
            catchError((error: unknown) => {
              this.isLoading.set(false);
              this.errorMessage.set(this.metricsService.errorMessage(error, this.i18n));
              return EMPTY;
            })
          )
        ),
        takeUntilDestroyed()
      )
      .subscribe((summary) => {
        this.summary.set(summary);
        this.isLoading.set(false);
      });

    // The school picker is for platform admins. Their profile can arrive after the
    // dashboard is built (page reload), so the list is fetched once it is known.
    const destroyRef = inject(DestroyRef);
    let schoolsRequested = false;
    effect(() => {
      if (!this.session.isPlatformAdmin() || schoolsRequested) return;
      schoolsRequested = true;
      untracked(() =>
        this.spaceService
          .getAllSchools()
          .pipe(takeUntilDestroyed(destroyRef))
          .subscribe({
            next: (schools) => this.schools.set(schools),
            error: () => this.schools.set([])
          })
      );
    });
    this.load();
  }

  load(): void {
    this.isLoading.set(true);
    this.errorMessage.set('');
    this.load$.next();
  }

  onRange(range: RagRange): void {
    this.range.set(range);
    this.load();
  }

  onSchool(schoolId: string): void {
    this.schoolId.set(schoolId);
    this.load();
  }
}

function baseChart(type: 'bar' | 'line', noDataText: string): Partial<ApexOptions> {
  return {
    chart: {
      type,
      height: 260,
      fontFamily: "'Glacial Indifference', sans-serif",
      toolbar: { show: false },
      background: 'transparent',
      animations: { enabled: false }
    },
    dataLabels: { enabled: false },
    legend: { position: 'top', horizontalAlign: 'right' },
    grid: { strokeDashArray: 4 },
    noData: { text: noDataText }
  };
}

/** One label per bucket, thinned out on 30 days so the dates stay readable. */
function xAxis(series: RagSummaryPoint[], locale = 'en-US'): ApexXAxis {
  return {
    categories: series.map((p) => bucketLabel(p.bucket, locale)),
    tickAmount: series.length > 14 ? 10 : undefined,
    labels: { rotate: 0, hideOverlappingLabels: true }
  };
}
