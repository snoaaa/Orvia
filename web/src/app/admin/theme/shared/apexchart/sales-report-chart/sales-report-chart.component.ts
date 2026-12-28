// angular import
import { Component, computed, inject, viewChild } from '@angular/core';

// project import
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';

// third party
import { NgApexchartsModule, ChartComponent, ApexOptions } from 'ng-apexcharts';

@Component({
  selector: 'app-sales-report-chart',
  imports: [NgApexchartsModule],
  templateUrl: './sales-report-chart.component.html',
  styleUrl: './sales-report-chart.component.scss'
})
export class SalesReportChartComponent {
  readonly i18n = inject(I18nService);
  chart = viewChild.required<ChartComponent>('chart');
  readonly chartOptions = computed<Partial<ApexOptions>>(() => {
    const ch = this.i18n.dict().charts;
    return {
      chart: {
        type: 'bar',
        height: 430,
        fontFamily: "'Glacial Indifference', sans-serif",
        toolbar: {
          show: false
        },
        background: 'transparent'
      },
      plotOptions: {
        bar: {
          columnWidth: '30%',
          borderRadius: 4
        }
      },
      stroke: {
        show: true,
        width: 8,
        colors: ['transparent']
      },
      dataLabels: {
        enabled: false
      },
      legend: {
        position: 'top',
        horizontalAlign: 'right',
        show: true,
        fontFamily: `'Glacial Indifference', sans-serif`,
        offsetX: 10,
        offsetY: 10,
        labels: {
          useSeriesColors: false
        },
        itemMargin: {
          horizontal: 15,
          vertical: 5
        }
      },
      series: [
        {
          name: ch.uploaded,
          data: [64, 88, 102, 95, 121, 137]
        },
        {
          name: ch.processed,
          data: [58, 81, 94, 90, 112, 128]
        }
      ],
      xaxis: {
        categories: [...ch.monthsShort.slice(0, 6)],
        labels: {
          style: {
            colors: ['#222', '#222', '#222', '#222', '#222', '#222']
          }
        }
      },
      tooltip: {
        theme: 'light'
      },
      colors: ['#475569', '#A1A1AA'],
      grid: {
        borderColor: '#f5f5f5'
      }
    };
  });
}
