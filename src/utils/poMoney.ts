// One definition of what a purchase order still owes, shared by Account
// Payable, Supplier Bills, the dashboards and the PO list: goods returned to
// the supplier (migrations/add_purchase_returns.sql) credit the bill, so the
// balance is total - returned - paid everywhere, not total - paid. On a
// store without the migration returned_amount is simply absent (0).
import type { PurchaseOrder } from '../types';

type PoMoney = Pick<PurchaseOrder, 'total_amount' | 'amount_paid' | 'returned_amount'>;

/** What the bill effectively comes to after supplier credits. */
export const poEffectiveTotal = (po: PoMoney): number =>
    Math.max(0, (po.total_amount || 0) - (po.returned_amount || 0));

/** What is still owed: effective total minus what was paid. */
export const poOutstanding = (po: PoMoney): number =>
    poEffectiveTotal(po) - (po.amount_paid || 0);

/** The payment status the stored figures imply (the DB payment path does
 * not know returned_amount yet, so callers re-derive it after a change). */
export const poImpliedPaymentStatus = (po: PoMoney): 'Paid' | 'Partial' | 'Unpaid' => {
    const paid = po.amount_paid || 0;
    if ((po.total_amount || 0) > 0 && poEffectiveTotal(po) <= paid + 0.005) return 'Paid';
    return paid > 0 ? 'Partial' : 'Unpaid';
};
