import { randomInt } from 'node:crypto';

/** The payment company's checkout (card / Easypaisa / JazzCash). It confirms payments on POST /webhooks/payments. */
export abstract class PaymentProvider {
  abstract checkout(payment: { ref: string; amount: number; driverId: string }): Promise<{ checkoutUrl: string }>;
}

class DevPaymentProvider extends PaymentProvider {
  async checkout({ ref }: { ref: string }) {
    return { checkoutUrl: `https://pay.invalid/checkout/${ref}` };
  }
}

// shortcut: no payment company chosen yet (owner, 22 Dec 2026); plug its checkout API in here before launch.
export const paymentProvider = {
  provide: PaymentProvider,
  useFactory: (): PaymentProvider => {
    if (process.env.NODE_ENV === 'production') throw new Error('No payment company configured; refusing fake checkouts in production');
    return new DevPaymentProvider();
  },
};

/** Our own payment reference, e.g. FEE482913004571. Unique in the database; random so it can't be guessed. */
export const newRef = (prefix: 'FEE' | 'TOP') => `${prefix}${randomInt(100_000_000_000, 999_999_999_999)}`;
