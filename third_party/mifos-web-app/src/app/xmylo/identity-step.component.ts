/** Xmylo: first step of opening a customer. The BVN and / or NIN is checked, and its record fills in the form. */
import { ChangeDetectionStrategy, Component, EventEmitter, Output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatStepperNext } from '@angular/material/stepper';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { XmyloScreen } from './xmylo-screen';

export interface VerifiedPerson {
  firstName: string;
  middleName: string | null;
  lastName: string;
  dateOfBirth: string | null;
  gender: string | null;
  phone: string | null;
  address: { line: string | null; city: string | null; state: string | null } | null;
}
export interface VerifiedIdentity {
  bvn: string | null;
  nin: string | null;
  person: VerifiedPerson;
}

@Component({
  selector: 'xmylo-identity-step',
  templateUrl: './identity-step.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule,
    MatStepperNext
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class IdentityStepComponent extends XmyloScreen {
  @Output() verified = new EventEmitter<VerifiedIdentity | null>();
  readonly answer = signal<any>(null);
  bvn = '';
  nin = '';
  address = { line: '', city: '', state: '' };

  async check() {
    const [
      bvn,
      nin
    ] = [
      this.bvn.replace(/\s+/g, ''),
      this.nin.replace(/\s+/g, '')
    ];
    this.answer.set(null);
    this.verified.emit(null);
    await this.run(async () => {
      const a = await this.api.post('identity/lookup', { bvn, nin });
      this.answer.set(a);
      if (!a.ok) return;
      this.address = {
        line: a.person.address?.line ?? '',
        city: a.person.address?.city ?? '',
        state: a.person.address?.state ?? ''
      };
      this.verified.emit({ bvn: bvn || null, nin: nin || null, person: a.person });
    });
  }

  /** Changing a number after the check throws the answer away. */
  changed() {
    if (!this.answer()) return;
    this.answer.set(null);
    this.verified.emit(null);
  }
}
