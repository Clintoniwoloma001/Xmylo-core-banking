/** Xmylo: what every screen here shares: one message area, and one action at a time. */
import { Directive, inject, signal } from '@angular/core';
import { StaffAccess, XmyloApiService } from './xmylo-api.service';

@Directive()
export abstract class XmyloScreen {
  protected api = inject(XmyloApiService);
  readonly access = signal<StaffAccess | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly done = signal<string | null>(null);

  async run(work: () => Promise<unknown>, done: string | null = null): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set(null);
    this.done.set(null);
    try {
      await work();
      this.done.set(done);
      return true;
    } catch (e) {
      this.error.set((e as Error).message);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  download(path: string) {
    return this.run(() => this.api.download(path));
  }

  time(iso: string | null | undefined): string {
    return iso
      ? new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })
      : '';
  }

  naira(n: number | null | undefined): string {
    return n === null || n === undefined
      ? ''
      : `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  entries(o: Record<string, number> | null | undefined): [
    string,
    number
  ][] {
    return Object.entries(o ?? {});
  }
}
