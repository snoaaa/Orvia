// angular import
import { Component, computed, inject, signal, viewChild } from '@angular/core';

// project import
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';

// third party
import { NgApexchartsModule, ChartComponent, ApexOptions } from 'ng-apexcharts';

@Component({
  selector: 'app-monthly-bar-chart',
  imports: [NgApexchartsModule],
  templateUrl: './monthly-bar-chart.component.html',
  styleUrl: './monthly-bar-chart.component.scss'
})
export class MonthlyBarChartComponent {
  readonly i18n = inject(I18nService);
  readonly activePeriod = signal<'week' | 'month'>('week');
  // public props
  chart = viewChild.required<ChartComponent>('chart');
  readonly chartOptions = computed<Partial<ApexOptions>>(() => {
    const ch = this.i18n.dict().charts;
    const isMonth = this.activePeriod() === 'month';
    return {
      chart: {
        height: 450,
        type: 'area',
        fontFamily: "'Glacial Indifference', sans-serif",
        toolbar: {
          show: false
        },
        background: 'transparent'
      },
      dataLabels: {
        enabled: false
      },
      // Slate-blue primary with the shaded area under the line, neutral secondary as a dashed line.
      colors: ['#475569', '#A1A1AA'],
      fill: {
        type: 'gradient',
        gradient: {
          inverseColors: false,
          shade: 'light',
          type: 'vertical',
          opacityFrom: 0.65,
          opacityTo: 0.5,
          stops: [0, 100, 100]
        }
      },
      series: [
        {
          name: ch.successfulLogins,
          data: isMonth
            ? [820, 910, 1040, 980, 1120, 760, 690, 1240, 1310, 1180, 1090, 640]
            : [42, 51, 38, 64, 58, 21, 12]
        },
        {
          name: ch.failedLogins,
          data: isMonth ? [41, 38, 57, 44, 61, 33, 29, 52, 74, 66, 48, 31] : [3, 5, 2, 7, 4, 1, 0]
        }
      ],
      stroke: {
        curve: 'smooth',
        width: 2,
        dashArray: [0, 6]
      },
      xaxis: {
        categories: [...(isMonth ? ch.monthsShort : ch.daysShort)],
        labels: {
          style: {
            colors: [
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c',
              '#8c8c8c'
            ]
          }
        },
        axisBorder: {
          show: true,
          color: '#f0f0f0'
        },
        tickAmount: isMonth ? 11 : 7
      },
      yaxis: {
        labels: {
          style: {
            colors: ['#8c8c8c']
          }
        }
      },
      grid: {
        strokeDashArray: 0,
        borderColor: '#f5f5f5'
      },
      theme: {
        mode: 'light'
      }
    };
  });

  // public method
  toggleActive(value: string): void {
    this.activePeriod.set(value === 'month' ? 'month' : 'week');
  }
}
