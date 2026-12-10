import { randomInt } from 'node:crypto';

/** Gets a payable bill number (1Bill / JazzCash / Easypaisa) from the payment partner. */
export abstract class BillIssuer {
  abstract issue(bill: { id: string; amount: number; driverId: string }): Promise<string>;
}

class DevBillIssuer extends BillIssuer {
  async issue() {
    return `DEV${randomInt(100_000_000_000, 999_999_999_999)}`;
  }
}

// shortcut: no payment partner chosen yet; plug its bill API in here before launch.
export const billIssuerProvider = {
  provide: BillIssuer,
  useFactory: (): BillIssuer => {
    if (process.env.NODE_ENV === 'production') throw new Error('No payment partner configured; refusing fake bill numbers in production');
    return new DevBillIssuer();
  },
};
