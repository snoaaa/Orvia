// Angular import
import { Component, inject, signal } from '@angular/core';
import { RouterModule } from '@angular/router';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { LanguageSwitcherComponent } from 'src/app/admin/core/i18n/language-switcher.component';

@Component({
  selector: 'app-auth-register',
  imports: [RouterModule, LanguageSwitcherComponent],
  templateUrl: './auth-register.component.html',
  styleUrl: './auth-register.component.scss'
})
export class AuthRegisterComponent {
  readonly i18n = inject(I18nService);
  readonly showPassword = signal(false);

  // public method
  SignUpOptions = [
    {
      image: 'assets/images/authentication/google.svg',
      name: 'Google'
    },
    {
      image: 'assets/images/authentication/twitter.svg',
      name: 'Twitter'
    },
    {
      image: 'assets/images/authentication/facebook.svg',
      name: 'Facebook'
    }
  ];

  togglePasswordVisibility(): void {
    this.showPassword.update((v) => !v);
  }
}
