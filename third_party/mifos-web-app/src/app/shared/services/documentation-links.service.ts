/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { Injectable } from '@angular/core';
import { environment } from '../../../environments/environment';
import { DOCUMENTATION_PATHS, DocumentationPage } from '../constants/documentation-links';

@Injectable({
  providedIn: 'root'
})
export class DocumentationLinksService {
  private readonly baseUrl = this.normalizeBaseUrl(environment.documentationBaseUrl);

  /** Whether this deployment has a help site (MIFOS_DOCUMENTATION_BASE_URL). Help links are hidden without one. */
  get available(): boolean {
    return this.baseUrl.length > 0;
  }

  /**
   * Build a full documentation URL for the given page key, or null when no help site is configured.
   */
  getUrl(page: DocumentationPage): string | null {
    const path = DOCUMENTATION_PATHS[page];
    if (!path) {
      console.warn(`Unknown documentation page key requested: ${page}`);
      return this.available ? this.baseUrl : null;
    }
    return this.buildUrl(path);
  }

  /**
   * Open the documentation URL for the given page key.
   */
  open(page: DocumentationPage, target: string = '_blank'): void {
    const url = this.getUrl(page);
    if (!url) {
      return;
    }
    const windowFeatures = target === '_blank' ? 'noopener' : undefined;
    window.open(url, target, windowFeatures);
  }

  private normalizeBaseUrl(value: string): string {
    return (value || '').replace(/\/+$/, '');
  }

  private buildUrl(path: string): string | null {
    if (/^https?:\/\//i.test(path)) {
      return path;
    }
    if (!this.available) {
      return null;
    }
    const cleanPath = path.replace(/^\/+/, '');
    return `${this.baseUrl}/${cleanPath}`;
  }
}
