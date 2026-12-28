import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { AppLocale } from './i18n.types';
import { I18nService } from './i18n.service';

@Component({
  selector: 'app-language-switcher',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="orvia-lang-switcher"
      [class.compact]="compact()"
      role="group"
      [attr.aria-label]="i18n.dict().language.ariaLabel"
    >
      <svg
        class="lang-globe"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9.5" />
        <path d="M2.5 12h19" />
        <path d="M12 2.5a14.5 14.5 0 0 0 0 19a14.5 14.5 0 0 0 0-19Z" />
      </svg>
      <button
        type="button"
        id="lang-switch-en"
        class="lang-btn"
        [class.active]="i18n.locale() === 'en'"
        [attr.aria-pressed]="i18n.locale() === 'en'"
        [attr.aria-label]="i18n.dict().language.english"
        (click)="select('en')"
      >
        {{ i18n.dict().language.shortEn }}
      </button>
      <button
        type="button"
        id="lang-switch-fr"
        class="lang-btn"
        [class.active]="i18n.locale() === 'fr'"
        [attr.aria-pressed]="i18n.locale() === 'fr'"
        [attr.aria-label]="i18n.dict().language.french"
        (click)="select('fr')"
      >
        {{ i18n.dict().language.shortFr }}
      </button>
    </div>
  `,
  styles: [
    `
      .orvia-lang-switcher {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 3px 4px 3px 7px;
        border-radius: 999px;
        border: 1px solid var(--bs-border-color, #d9d9d9);
        background: var(--bs-body-bg, #ffffff);
        flex-shrink: 0;
      }

      .lang-globe {
        width: 14px;
        height: 14px;
        color: var(--bs-secondary-color, #6c757d);
        margin-right: 3px;
        flex-shrink: 0;
      }

      .lang-btn {
        border: 0;
        background: transparent;
        color: var(--bs-secondary-color, #595959);
        font-size: 0.75rem;
        font-weight: 600;
        line-height: 1.2;
        padding: 4px 8px;
        border-radius: 999px;
        cursor: pointer;
        transition:
          background-color 0.15s ease,
          color 0.15s ease;

        &:hover:not(.active) {
          color: var(--bs-body-color, #1a1a1a);
          background: rgba(0, 0, 0, 0.04);
        }

        &.active {
          background: var(--bs-primary, #1677ff);
          color: #ffffff;
        }
      }

      .orvia-lang-switcher.compact {
        padding: 2px 3px 2px 6px;

        .lang-globe {
          width: 13px;
          height: 13px;
          margin-right: 2px;
        }

        .lang-btn {
          font-size: 0.7rem;
          padding: 3px 6px;
        }
      }
    `
  ]
})
export class LanguageSwitcherComponent {
  readonly i18n = inject(I18nService);
  readonly compact = input<boolean>(false);

  select(locale: AppLocale): void {
    this.i18n.setLocale(locale);
  }
}
