/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

/** Angular Imports */
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  QueryList,
  ViewChild,
  ViewChildren,
  inject
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, ActivatedRoute } from '@angular/router';

/** Custom Services */
import { ClientsService } from '../clients.service';

/** Custom Components */
import { ClientGeneralStepComponent } from '../client-stepper/client-general-step/client-general-step.component';
import { ClientFamilyMembersStepComponent } from '../client-stepper/client-family-members-step/client-family-members-step.component';
import { ClientAddressStepComponent } from '../client-stepper/client-address-step/client-address-step.component';
import { ClientDatatableStepComponent } from '../client-stepper/client-datatable-step/client-datatable-step.component';

/** Custom Services */
import { SettingsService } from 'app/settings/settings.service';
import { MatStepper, MatStepperIcon, MatStep, MatStepLabel } from '@angular/material/stepper';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { ClientPreviewStepComponent } from '../client-stepper/client-preview-step/client-preview-step.component';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { Datatables } from 'app/core/utils/datatables';
import { IdentityStepComponent, VerifiedIdentity } from 'app/xmylo/identity-step.component';
import { catchError, concat, defer, map, of, switchMap, toArray } from 'rxjs';

/**
 * Create Client Component.
 */
@Component({
  selector: 'mifosx-create-client',
  templateUrl: './create-client.component.html',
  styleUrls: ['./create-client.component.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    MatStepper,
    MatStepperIcon,
    FaIconComponent,
    MatStep,
    MatStepLabel,
    ClientGeneralStepComponent,
    ClientFamilyMembersStepComponent,
    ClientAddressStepComponent,
    ClientDatatableStepComponent,
    ClientPreviewStepComponent,
    IdentityStepComponent
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class CreateClientComponent {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private clientsService = inject(ClientsService);
  private settingsService = inject(SettingsService);
  private destroyRef = inject(DestroyRef);
  private datatablesService = inject(Datatables);
  private cdr = inject(ChangeDetectorRef);

  /** True while the create client request is in flight. */
  isSubmitting = false;
  /** Idempotency key reused if the same submission is retried. */
  submitIdempotencyKey?: string;

  /** Client General Step */
  @ViewChild(ClientGeneralStepComponent, { static: true }) clientGeneralStep: ClientGeneralStepComponent;
  /** Client Family Members Step */
  @ViewChild('clientFamily') clientFamilyMembersStep: ClientFamilyMembersStepComponent;
  /** Client Address Step */
  @ViewChild('clientAddress') clientAddressStep: ClientAddressStepComponent;
  /** Get handle on dtclient tags in the template */
  @ViewChildren('dtclient') clientDatatables: QueryList<ClientDatatableStepComponent>;

  /** Xmylo: the BVN / NIN step, and what it confirmed. */
  @ViewChild('identityStep') identityStep: IdentityStepComponent;
  private identity: VerifiedIdentity | null = null;

  datatables: any = [];
  legalFormType = 1;

  /** Client Template */
  clientTemplate: any;
  /** Client Address Field Config */
  clientAddressFieldConfig: any;

  /**
   * Fetches client and address template from `resolve`
   * @param {ActivatedRoute} route Activated Route
   * @param {Router} router Router
   * @param {ClientsService} clientsService Clients Service
   * @param {SettingsService} settingsService Setting service
   */
  constructor() {
    this.route.data
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((data: { clientTemplate: any; clientAddressFieldConfig: any }) => {
        this.clientTemplate = data.clientTemplate;
        this.clientAddressFieldConfig = data.clientAddressFieldConfig;
        this.setDatatables();
      });
  }

  /**
   * Retrieves general information about client.
   */
  get clientGeneralForm() {
    return this.clientGeneralStep.createClientForm;
  }

  /**
   * Retrieves the client object
   */
  get client() {
    if (this.clientTemplate.isAddressEnabled) {
      return {
        ...this.clientGeneralStep.clientGeneralDetails,
        ...this.clientFamilyMembersStep.familyMembers,
        ...this.clientAddressStep.address
      };
    } else {
      return {
        ...this.clientGeneralStep.clientGeneralDetails,
        ...this.clientFamilyMembersStep.familyMembers
      };
    }
  }

  areFormvalids(): boolean {
    let areValids = this.clientGeneralForm.valid;
    if (this.clientTemplate.isAddressEnabled) {
      areValids = areValids && this.clientAddressStep.address.address.length > 0;
    }
    if (this.clientTemplate.datatables && this.clientTemplate.datatables.length > 0 && this.clientDatatables) {
      this.clientDatatables.forEach((clientDatatable: ClientDatatableStepComponent) => {
        areValids = areValids && clientDatatable.datatableForm.valid;
      });
    }

    return areValids;
  }

  setDatatables(): void {
    this.datatables = [];
    let legalFormTypeVal = 'person';
    if (this.legalFormType === 2) {
      legalFormTypeVal = 'entity';
    }
    if (this.clientTemplate.datatables) {
      this.clientTemplate.datatables.forEach((datatable: any) => {
        if (datatable.entitySubType.toLowerCase() === legalFormTypeVal) {
          this.datatables.push(datatable);
        }
      });
    }
  }

  legalFormChange(eventData: { legalForm: number }) {
    this.legalFormType = eventData.legalForm;
    // The form puts empty name fields back when the customer type changes, so fill them in again.
    if (eventData.legalForm === 1 && this.identity) queueMicrotask(() => this.useIdentity(this.identity));
    this.setDatatables();
  }

  /**
   * Xmylo: fills the form from the verified BVN / NIN record. Name, date of birth and gender are locked, because
   * they must match the record; phone stays editable. null unlocks everything.
   */
  useIdentity(identity: VerifiedIdentity | null) {
    this.identity = identity;
    const form = this.clientGeneralForm;
    const locked = [
      'firstname',
      'middlename',
      'lastname',
      'dateOfBirth',
      'genderId'
    ];
    locked.forEach((name) => form.get(name)?.enable({ emitEvent: false }));
    if (!identity) return;
    const p = identity.person;
    const gender = (this.clientTemplate.genderOptions ?? []).find(
      (g: any) => g.name.toLowerCase() === p.gender?.toLowerCase()
    );
    const [
      y,
      m,
      d
    ] = (p.dateOfBirth ?? '').split('-').map(Number);
    const values: Record<string, any> = {
      firstname: p.firstName,
      middlename: p.middleName ?? '',
      lastname: p.lastName,
      dateOfBirth: y ? new Date(y, m - 1, d) : '',
      genderId: gender?.id ?? ''
    };
    form.patchValue({ ...values, mobileNo: form.value.mobileNo || (p.phone ?? '') });
    locked.filter((name) => values[name] !== '').forEach((name) => form.get(name)?.disable({ emitEvent: false }));
    this.cdr.markForCheck();
  }

  /** Xmylo: saves the verified BVN / NIN and the address on the new customer. A failed one is shown by the console and the rest still run. */
  private saveIdentity(clientId: string) {
    const identity = this.identity;
    if (!identity || this.legalFormType !== 1) return of([]);
    const { line, city, state } = this.identityStep.address;
    return this.clientsService.getClientIdentifierTemplate(clientId).pipe(
      switchMap((template: any) => {
        const typeId = (name: string) =>
          template.allowedDocumentTypes.find((t: any) => t.name.toUpperCase() === name)?.id;
        const calls = ([
            'bvn',
            'nin'
          ] as const)
          .filter((key) => identity[key] && typeId(key.toUpperCase()))
          .map((key) =>
            this.clientsService.addClientIdentifier(clientId, {
              documentTypeId: typeId(key.toUpperCase()),
              documentKey: identity[key],
              status: 'Active',
              description: 'Checked by staff at opening'
            } as any)
          );
        if (line.trim()) {
          calls.push(
            this.clientsService.addClientDatatableEntry(clientId, 'xmylo_kyc_profile', {
              residential_address: line.trim(),
              city: city.trim(),
              state: state.trim(),
              locale: 'en',
              dateFormat: 'yyyy-MM-dd'
            })
          );
        }
        return concat(...calls.map((call) => defer(() => call).pipe(catchError(() => of(null))))).pipe(toArray());
      }),
      catchError(() => of([]))
    );
  }

  datatableLabel(datatable: any): string {
    return this.datatablesService.getDisplayLabel(datatable.registeredTableName);
  }

  /**
   * Submits the create client form.
   */
  submit() {
    if (this.isSubmitting) {
      return;
    }
    if (!this.submitIdempotencyKey) {
      this.submitIdempotencyKey =
        globalThis.crypto?.randomUUID?.() ?? `create-client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    this.isSubmitting = true;
    this.cdr.markForCheck();

    const locale = this.settingsService.language.code;
    const dateFormat = this.settingsService.dateFormat;
    const clientData = {
      ...this.client,
      dateFormat,
      locale
    };

    if (this.clientTemplate.datatables && this.clientTemplate.datatables.length > 0) {
      const datatables: any[] = [];
      this.clientDatatables.forEach((clientDatatable: ClientDatatableStepComponent) => {
        datatables.push(clientDatatable.payload);
      });
      if (datatables.length > 0) {
        clientData['datatables'] = datatables;
      }
    }

    this.clientsService
      .createClient(clientData, this.submitIdempotencyKey)
      .pipe(switchMap((response: any) => this.saveIdentity(response.resourceId).pipe(map(() => response))))
      .subscribe({
        next: (response: any) => {
          this.submitIdempotencyKey = undefined;
          this.router.navigate(
            [
              '../',
              response.resourceId
            ],
            { relativeTo: this.route }
          );
        },
        error: () => {
          // Fineract replays the stored response for a reused key, so a corrected form needs a new key.
          this.submitIdempotencyKey = undefined;
          this.isSubmitting = false;
          this.cdr.markForCheck();
        }
      });
  }
}
