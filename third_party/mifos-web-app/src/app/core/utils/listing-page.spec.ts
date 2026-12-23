/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { uniqueRows, validateListingPage } from './listing-page';

describe('client list with repeated customers', () => {
  const rows = [
    { id: 3 },
    { id: 2 },
    { id: 2 },
    { id: 1 }
  ];

  it('accepts a customer returned once per identity document and shows them once', () => {
    expect(uniqueRows(validateListingPage(rows, 4, 0, 50, 4, true)).map((r) => r.id)).toEqual([
      3,
      2,
      1
    ]);
  });

  it('still refuses repeats elsewhere and incomplete pages everywhere', () => {
    expect(() => validateListingPage(rows, 4, 0, 50)).toThrow();
    expect(() => validateListingPage(rows, 9, 0, 50, 9, true)).toThrow();
  });
});
