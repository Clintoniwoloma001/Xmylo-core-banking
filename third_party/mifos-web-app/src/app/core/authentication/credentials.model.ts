/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

/**
 * Credentials model.
 */
export interface Credentials {
  accessToken?: string;
  authenticated: boolean;
  base64EncodedAuthenticationKey?: string;
  isTwoFactorAuthenticationRequired?: boolean;
  officeId: number;
  officeName: string;
  staffId?: number;
  staffDisplayName?: string;
  organizationalRole?: any;
  permissions: string[];
  roles: any;
  userId: number;
  username: string;
  shouldRenewPassword: boolean;
  rememberMe?: boolean;
  /** Identifies one sign-in. It stays the same across token refreshes and changes on every new login. */
  sessionId?: string;
}

/** Role Fineract gives to internet banking customers. */
const CUSTOMER_ROLE = 'Self Service User';

/**
 * Fineract accepts an internet banking customer's login on the staff endpoint too. The server refuses
 * them staff data, but they would land in an empty console, so the login is turned away instead.
 */
export function isCustomerLogin(credentials: Pick<Credentials, 'roles'>): boolean {
  const roles = Array.isArray(credentials?.roles) ? credentials.roles : [];
  return roles.length > 0 && roles.every((role: { name?: string }) => role?.name === CUSTOMER_ROLE);
}
