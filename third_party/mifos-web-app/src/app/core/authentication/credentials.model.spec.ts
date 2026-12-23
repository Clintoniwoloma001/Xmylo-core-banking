/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { isCustomerLogin } from './credentials.model';

describe('isCustomerLogin', () => {
  it('turns away a login that only holds the internet banking role', () => {
    expect(isCustomerLogin({ roles: [{ name: 'Self Service User' }] })).toBe(true);
  });

  it('lets staff in, including staff who are also customers', () => {
    expect(isCustomerLogin({ roles: [{ name: 'Branch Teller' }] })).toBe(false);
    expect(isCustomerLogin({ roles: [{ name: 'Self Service User' }, { name: 'Super user' }] })).toBe(false);
  });

  it('leaves logins without role data to the server', () => {
    expect(isCustomerLogin({ roles: undefined })).toBe(false);
    expect(isCustomerLogin({ roles: [] })).toBe(false);
  });
});
