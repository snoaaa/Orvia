import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { environment } from 'src/environments/environment';
import { I18nService } from './i18n.service';

/** Tells the API the language of the portal: a browser sends its own by default, not the one chosen here (#305). */
export const localeInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith(environment.apiUrl)) return next(req);
  return next(req.clone({ setHeaders: { 'Accept-Language': inject(I18nService).locale() } }));
};
