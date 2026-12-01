import { createContext, useContext, useState, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { supabase } from '../lib/supabase';
import { mapSaleEntity } from '../utils/mapper';
import { dispatchActivity } from '../utils/activityLogger';
import { nextJournalEntryNumber, entryDescription } from '../utils/journalEntryNumber';
import { codReceiptDebitId, codTicksFor, depositDefaultFor, defaultCodPaymentMethods, getFileBooksCod, isCashBankAccount, isCodReceivableAccount, pickCashBankAccount, type PayStatusAccountKind } from '../utils/cashBankAccounts';
import { isMissingCurrencyColumnError, shopRate, stripCurrency, type Currency, type MoneyMeta } from '../utils/currency';
import { salesmanClaimFor, stripClaimBookingFields } from '../utils/paymentClaim';
import { tagRows, tagTransactionsAndEntries } from '../utils/currencyTags';
import { insertJournalLines } from '../utils/journalEntryLines';
import { callDbFunction, noticesOf, rpcWithSession, resetGuardedSignatureCache } from '../utils/dbFunctions';
import { setSessionAuth, registerSessionExpiredHandler } from '../utils/session';
import { createRetryKeys } from '../utils/retryKey';
import { fetchAll } from '../utils/fetchAll';
import { outstandingReceipt, poReceiveMarker } from '../utils/receivePurchaseOrder';
import { isFifoReadMissingError, isMissingColumnError } from '../utils/supabaseErrors';
import { applyConfigOpsLocally, assertValidConfigOps, type ConfigOps } from '../utils/configOps';
import { rejectionReasonList, rejectionReasonOp } from '../utils/rejectionReasons';
import { discountPresetList, withDiscountPreset, withoutDiscountPreset, type DiscountPreset } from '../utils/discountPresets';
import { courierTypeMap, courierTypeOp, deliveryTypeList, deliveryTypeOp, freeCouriersOfTypeOp } from '../utils/deliveryTypes';
import { priceLevelList, withLevelGroup, withPriceLevel, withoutGroupOnLevels, withoutPriceLevel, type PriceLevel } from '../utils/priceLevels';
import { customerGroupList, customerGroupMemberMap, customerGroupMemberOp, customerGroupOp, freeMembersOfGroupOp, type CustomerGroupMembers } from '../utils/customerGroups';
import { BACKUP_TABLES, buildAccountIdMap, remapAccountIds, missingColumnFromError, stripColumn, type BackupAccountRow } from '../utils/backupRestore';
import { ALL_PERMISSIONS } from '../types';
import { orderStatusText } from '../utils/orderStatusRules';
import { tNow } from '../i18n/translate';
import type {
    Product,
    CartItem,
    Sale,
    StoreContextType,
    Customer,
    User,
    Role,
    Permission,
    Restock,
    Transaction,
    TelegramConfig,
    BlockedCustomer,
    Warehouse,
    WarehouseStock,
    PurchaseSettings,
    WholesaleSettings,
    SalesSettings,
    InventorySettings,
    WarehouseTransferInput,
    CustomDistrict,
    CustomCommune,
    StockCountReason
} from '../types';

interface ConfigState {
    shippingCompanies: string[];
    salesmen: string[];
    categories: string[];
    pages: string[];
    customerCare: string[];
    paymentMethods: string[];
    cities: string[];
    customDistricts?: CustomDistrict[];
    customCommunes?: CustomCommune[];
    removedDistrictCodes?: string[];
    removedCommuneCodes?: string[];
    pinnedProducts?: string[];
    pinnedOrderColumns?: string[]; // Added pinned order columns
    salesOrder?: string[]; // Added sales custom order
    productOrder?: string[]; // Custom order for the All Stock inventory table
    shippingRates?: Record<string, number>; // Cost per item for each shipping company
    // Couriers whose Get File books the receipt to 1210 COD receivable at once
    // (Sales Setup › Shipping Company; set_order_payment reads this key).
    codGetFileCompanies?: string[];
    // Pay By methods whose receipt is courier-collected (Sales Setup › Pay
    // By; set_order_payment reads this key). Absent: a Method named COD.
    codPaymentMethods?: string[];
    // Sales Setup › Rejection Reasons. Absent: the defaults (rejectionReasons.ts).
    rejectionReasons?: string[];
    // Sales Setup › Discounts (Checkout's quick picks; discountPresets.ts).
    discountPresets?: DiscountPreset[];
    // Sales Setup › Delivery Types: the list, and courier -> type.
    deliveryTypes?: string[];
    courierDeliveryTypes?: Record<string, string>;
    // Sales Setup › Customer Groups (customerGroups.ts).
    customerGroups?: string[];
    customerGroupMembers?: Record<string, unknown>;
    // Sales Setup › Price Levels (priceLevels.ts).
    priceLevels?: unknown;
    trackingUrlTemplates?: Record<string, string>; // Company -> tracking page URL with {tracking}
    users?: User[];
    roles?: Role[];
    storeAddress?: string;
    storeName?: string;
    email?: string;
    phone?: string;
    timezone?: string;
    taxRate?: number;
    currency?: string;
    khrExchangeRate?: number;
    khrExchangeRateUpdatedAt?: string;
    logo?: string;
    telegramBotToken?: string;
    telegramChatId?: string;
    telegramConfigs?: TelegramConfig[];
    blockedCustomers?: BlockedCustomer[];
    purchaseSettings?: PurchaseSettings;
    wholesaleSettings?: WholesaleSettings;
    salesSettings?: SalesSettings;
    inventorySettings?: InventorySettings;
}
// Add Stock retries reuse the restock id of a failed identical add (see addStock).
const addStockKeys = createRetryKeys();

// A failed order create keeps its id, so the retry finds the order already
// saved (create_retail_order reports it as created) instead of making a
// second one. Same idea as utils/retryKey.ts, with the Date.now()-style ids
// orders use. Payment saves reuse utils/retryKey.ts for their income row id.
const ORDER_RETRY_WINDOW_MS = 10 * 60 * 1000;
const pendingOrderIds = new Map<string, { id: string; at: number }>();
const paymentTxKeys = createRetryKeys();

const generateUUID = () => {
    if (typeof window !== 'undefined' && window.crypto && window.crypto.randomUUID) {
        return window.crypto.randomUUID();
    }
    // Fallback using Math.random for insecure environments (like local HTTP)
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
};

// Shared account resolution for the retail-receipt ledger postings below: the
// Sales Revenue account, plus the cash/bank account for a given (optional)
// `depositAccountId`. When no id is given, falls back to an active Asset-type
// account whose name matches /cash|bank/i.
// Sales Setup's default deposit accounts, mirrored from the provider's config
// so the module-level posting helpers below (which have no hooks) use them.
let retailDepositDefaults: SalesSettings = {};

async function resolveRetailLedgerAccounts(depositAccountId?: string, payBy?: string | null, currency?: Currency,
    // Which Pay Status's Sales Setup account applies when nothing is picked
    // (Account by Pay Status; absent = the plain default).
    statusKind?: PayStatusAccountKind): Promise<{
    revenueAcc: { id: string; account_code: string; account_name: string; account_type: string } | undefined;
    cashAccId: string | undefined;
    pool: { id: string; account_code: string; account_name: string; account_type: string }[];
}> {
    const { data: coa } = await supabase.from('chart_of_accounts')
        .select('id, account_code, account_name, account_type').eq('is_active', true);
    const pool = coa || [];
    const revenueAcc = pool.find(a => a.account_code === '4000')
        || pool.find(a => a.account_type === 'Revenue' && /sales revenue/i.test(a.account_name))
        || pool.find(a => a.account_type === 'Revenue');
    // Revenue flow: an explicitly picked account wins, otherwise all revenue
    // lands in the bank account by default (see pickCashBankAccount).
    // A riel payment (currency 'KHR') picks among the riel accounts; any
    // other never lands on one.
    // With no account picked, Sales Setup's default for this currency wins
    // over the bank guess (a Cash method still goes to Cash on Hand).
    const cashAccId = depositAccountId || pickCashBankAccount(pool, payBy, { preferBank: true, currency, defaultId: depositDefaultFor(retailDepositDefaults, currency, statusKind) })?.id;
    return { revenueAcc, cashAccId, pool };
}

// The riel details to record with an order payment (updateOrder's opts):
// which income category the money went to ('ថ្លៃដឹក' delivery fee,
// 'កក់ប្រាក់' deposit, 'លក់រាយ' sale); all income rows when absent.
// expectMoney: the deposit and total the screen worked a new total out
// from (Settle's Received Amount); the save is refused if the order's
// stored values have moved since, so income is never booked against a
// deposit this screen didn't see.
// split: a Settle-form settlement taken part in dollars, part in riel —
// usdAmount is the dollar part, money the riel part's details, and
// khrAccountId the riel cash/bank account (resolved by currency when
// absent). The database books two rows and two entries in one transaction.
// noticeSink: where this save's notices and refusal messages go instead of
// their own blocking alert() each. A bulk edit passes one shared array over
// the whole batch and shows a single combined dialog at the end — without
// it, N orders with POSTED receipts meant N alerts in a row.
export type OrderMoneyOpts = { money?: MoneyMeta & { category?: string }; expectMoney?: { deposit: number; total: number };
    split?: { usdAmount: number; khrAccountId?: string; money: MoneyMeta }; noticeSink?: string[] };

// Tags the income rows set_order_payment returned (new ones and a corrected
// one) and their journal entries with the riel details, or clears a row
// that was riel when the correction is in USD. On a retried save whose rows
// were already written (already_applied), the row is the retry id. Returns
// the rows with the details merged in for the local cache. Never throws.
async function tagOrderMoney(rows: Transaction[], money: MoneyMeta & { category?: string }, retryTxId?: string): Promise<Transaction[]> {
    const { category, ...meta } = money;
    const mine = rows.filter(r => !category || r.category === category);
    const ids = mine.map(r => r.id);
    if (!ids.length && retryTxId) ids.push(retryTxId);
    if (!ids.length) return rows;
    if (meta.currency === 'KHR') {
        const res = await tagTransactionsAndEntries(ids, meta);
        if (res !== 'tagged') return rows;
        return rows.map(r => (ids.includes(r.id) ? { ...r, ...meta } : r));
    }
    // USD: only a row that was riel needs clearing (a correction).
    const wasKhr = mine.filter(r => r.currency === 'KHR').map(r => r.id);
    if (!wasKhr.length) return rows;
    await tagTransactionsAndEntries(wasKhr, null, { clear: true });
    return rows.map(r => (wasKhr.includes(r.id) ? { ...r, currency: null, original_amount: null, exchange_rate: null } : r));
}

const roundCents = (n: number) => Math.round(n * 100) / 100;

// The FIFO cost of an order could not be read: the entry that would carry
// it is not written, and the error reaches the user.
class CogsReadError extends Error {}

// An order's retail COGS at FIFO: the cost frozen on each line when it
// shipped (sale_items.cogs_cost), or a peek of the next inventory layers for
// a line that has not shipped — the order_cogs RPC
// (migrations/add_fifo_costing.sql), the same figure the server books at
// settlement. Only a store without that function, or whose guarded wrapper
// answers "FIFO costing is not set up" (add_session_guards.sql run without
// the FIFO packs), falls back to the lines' cogs_cost where they have one and
// each product's purchase_cost otherwise; any other failure throws, so no
// estimate is booked in place of the FIFO cost. null when the order can't be
// read.
async function retailCogsAmount(orderId: string): Promise<number | null> {
    const { data, error } = await rpcWithSession('order_cogs', { p_order_id: orderId });
    if (error && !isFifoReadMissingError(error)) {
        throw new CogsReadError(`Could not read this order's cost of goods (order_cogs): ${error.message || error}`);
    }
    if (!error) {
        return data !== null && data !== undefined && Number.isFinite(Number(data)) ? roundCents(Number(data)) : null;
    }
    type Line = { product_id: string | null; quantity: number | null; cogs_cost?: number | null };
    let items: Line[] | null = null;
    const withCost = await supabase.from('sale_items').select('product_id, quantity, cogs_cost').eq('sale_id', orderId);
    if (!withCost.error) {
        items = withCost.data as Line[];
    } else {
        // A store without the FIFO columns.
        const plain = await supabase.from('sale_items').select('product_id, quantity').eq('sale_id', orderId);
        if (plain.error) return null;
        items = plain.data as Line[];
    }
    if (!items || items.length === 0) return null;
    const productIds = Array.from(new Set(items.map(i => i.product_id).filter((id): id is string => !!id)));
    if (productIds.length === 0) return null;
    const { data: products, error: prodErr } = await supabase
        .from('products').select('id, purchase_cost').in('id', productIds);
    if (prodErr) return null;
    const costOf = new Map((products || []).map(p => [p.id, Number(p.purchase_cost) || 0]));
    return roundCents(items.reduce((s, i) => {
        if (!i.product_id) return s;
        if (i.cogs_cost !== null && i.cogs_cost !== undefined) return s + (Number(i.cogs_cost) || 0);
        return s + (costOf.get(i.product_id) || 0) * (Number(i.quantity) || 0);
    }, 0));
}

// Standard-accounting COGS lines for a retail settlement: Dr Cost of Goods
// Sold, Cr Inventory at the items' FIFO cost (retailCogsAmount). Returns null
// when the cost is zero or the chart is missing either account, so the
// caller just posts the revenue side alone. Throws when the cost can't be
// read: callers must not write the entry without it.
async function retailCogsLines(
    orderId: string,
    pool: { id: string; account_code: string; account_name: string; account_type: string }[]
): Promise<{ account_id: string; debit: number; credit: number; description?: string }[] | null> {
    const cogsAcc = pool.find(a => a.account_code === '5000')
        || pool.find(a => a.account_type === 'Expense' && /cost of goods|cogs/i.test(a.account_name));
    const inventoryAcc = pool.find(a => a.account_code === '1300')
        || pool.find(a => a.account_type === 'Asset' && /inventor|stock/i.test(a.account_name));
    if (!cogsAcc || !inventoryAcc) return null;
    const cost = await retailCogsAmount(orderId);
    if (cost === null || cost <= 0) return null;
    return [
        { account_id: cogsAcc.id, debit: cost, credit: 0, description: 'Cost of goods sold' },
        { account_id: inventoryAcc.id, debit: 0, credit: cost, description: 'Inventory at cost' },
    ];
}

// The server records on each sale_items row the COGS the ledger holds for it
// (cogs_booked) whenever it books retail COGS; an entry the app books itself
// records it the same way, or the FIFO check (fifo_inventory_check) reports
// it as a variance. A line holding units takes its own frozen cost; the rest
// of the amount is split over the other product lines by quantity. Skipped
// on a store without the FIFO columns; best effort, never fails a posting.
async function recordRetailCogsBooked(orderId: string, amount: number): Promise<void> {
    try {
        type Line = { id: string; product_id: string | null; quantity: number | null; cogs_cost: number | null; cogs_booked: number | null };
        const { data, error } = await supabase.from('sale_items')
            .select('id, product_id, quantity, cogs_cost, cogs_booked').eq('sale_id', orderId);
        if (error || !data) return;
        const lines = (data as Line[]).filter(l => !!l.product_id);
        if (lines.length === 0 || !amount) return;
        const share = new Map<string, number>();
        let left = amount;
        const frozen = lines.filter(l => l.cogs_cost !== null && l.cogs_cost !== undefined);
        const open = lines.filter(l => l.cogs_cost === null || l.cogs_cost === undefined);
        for (const l of frozen) {
            const v = roundCents(Number(l.cogs_cost) || 0);
            share.set(l.id, v);
            left -= v;
        }
        const openQty = open.reduce((s, l) => s + Math.max(Number(l.quantity) || 0, 0), 0);
        const base = left;
        open.forEach((l, i) => {
            const v = i === open.length - 1 ? roundCents(left)
                : openQty > 0 ? roundCents(base * Math.max(Number(l.quantity) || 0, 0) / openQty) : 0;
            share.set(l.id, v);
            left -= v;
        });
        if (open.length === 0 && Math.abs(left) >= 0.005) {
            const last = frozen[frozen.length - 1];
            share.set(last.id, roundCents((share.get(last.id) || 0) + left));
        }
        for (const l of lines) {
            const v = share.get(l.id) || 0;
            if (!v) continue;
            const { error: upErr } = await supabase.from('sale_items')
                .update({ cogs_booked: roundCents((Number(l.cogs_booked) || 0) + v) }).eq('id', l.id);
            if (upErr) { console.warn('Could not record the booked COGS on order', orderId, upErr); return; }
        }
    } catch (e) {
        console.warn('Could not record the booked COGS on order', orderId, e);
    }
}

// Serializes this tab's ledger posts: nextJournalEntryNumber is a non-atomic
// count-then-insert, so concurrent posts (a bulk settle fans out one per
// order) would all read the same counts and mint the same entry_number. The
// chain makes each post's insert land before the next one counts. Posts from
// other tabs/users keep the util's documented rare-race tradeoff.
let ledgerPostChain: Promise<unknown> = Promise.resolve();
function enqueueLedgerPost<T>(run: () => Promise<T>): Promise<T> {
    const result = ledgerPostChain.then(run, run);
    ledgerPostChain = result.catch(() => undefined);
    return result;
}

// COGS entry for an order with NO receipt entry to carry it: when the deposit
// covered the whole total, the Paid transition books no RCP row (nothing left
// to collect), so the cost side gets its own 2-line entry — Dr Cost of Goods
// Sold / Cr Inventory. Reference 'ORD-<id>-COGS'. Skipped while the order's
// ORD-<id>-COGS / -COGS-ADJ / -COGS-REV entries net above 0 in Inventory, so
// a revert/re-pay (or a later Post Now on the deposit row) can never book it
// twice; once a COGS-REV has reversed it, settling again books it again (as
// op_post_cogs_only does). Non-fatal.
async function postRetailCogsOnlyEntry(orderId: string, date: string, description: string, status: 'Draft' | 'Posted' = 'Draft'): Promise<void> {
    return enqueueLedgerPost(async () => {
    try {
        const reference = `ORD-${orderId}-COGS`;
        // select('*') so status is read where that column exists without failing where it doesn't.
        const { data: found, error: exErr } = await supabase.from('journal_entries')
            .select('*').in('reference_id', [reference, `${reference}-ADJ`, `${reference}-REV`]);
        if (exErr) return;
        type EntryRow = { id: string; reference_id: string; status?: string; created_at?: string };
        const rows = (found || []) as EntryRow[];
        const { pool } = await resolveRetailLedgerAccounts();
        if (rows.length > 0) {
            const inventoryAcc = pool.find(a => a.account_code === '1300')
                || pool.find(a => a.account_type === 'Asset' && /inventor|stock/i.test(a.account_name));
            let net = 0;
            if (inventoryAcc) {
                const { data: lines, error: lnErr } = await supabase.from('journal_entry_lines')
                    .select('debit, credit').in('journal_entry_id', rows.map(r => r.id)).eq('account_id', inventoryAcc.id);
                if (lnErr) return;
                net = (lines || []).reduce((s, l) => s + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
            }
            if (!inventoryAcc || roundCents(net) > 0) {
                // A companion an admin unposted (Draft) must follow a 'Posted'
                // request back to Posted — Post Now after Unpost — and moves to the
                // corrected date with it. An already-Posted companion stays untouched.
                const existing = rows.filter(r => r.reference_id === reference)
                    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
                if (existing && status === 'Posted' && existing.status === 'Draft') {
                    const { error: upErr } = await supabase.from('journal_entries')
                        .update({ status: 'Posted', date }).eq('id', existing.id);
                    if (upErr) console.error('Failed to re-post the COGS entry for order', orderId, upErr);
                }
                return;
            }
        }
        const cogs = await retailCogsLines(orderId, pool);
        if (!cogs) return;
        const entryNumber = await nextJournalEntryNumber('RCP', date);
        const entryPayload: Record<string, unknown> = {
            date,
            description: entryDescription(entryNumber, description) || description,
            reference_id: reference,
            status
        };
        if (entryNumber) entryPayload.entry_number = entryNumber;
        let entry: { id: string } | null | undefined;
        let jeErr: { message?: string } | null | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
            ({ data: entry, error: jeErr } = await supabase.from('journal_entries').insert([entryPayload]).select().single());
            if (!jeErr) break;
            if (/entry_number/i.test(jeErr.message || '') && 'entry_number' in entryPayload) { delete entryPayload.entry_number; continue; }
            break;
        }
        if (jeErr && /status/i.test(jeErr.message || '')) {
            console.warn('Skipped the COGS entry — this instance needs migrations/add_entry_status.sql');
            return;
        }
        if (jeErr || !entry) {
            console.error('Failed to create the COGS entry for order', orderId, jeErr);
            return;
        }
        const { error: lErr } = await insertJournalLines(cogs.map(l => ({ journal_entry_id: entry.id, ...l })));
        if (lErr) {
            console.error('Failed to create the COGS entry lines for order', orderId, lErr);
            await supabase.from('journal_entries').delete().eq('id', entry.id);
        } else {
            await recordRetailCogsBooked(orderId, cogs[0].debit);
        }
    } catch (e) {
        if (e instanceof CogsReadError) throw e;
        console.error('Failed to post the COGS entry for order', orderId, e);
    }
    });
}

// Posts a journal entry (Draft by default) straight to the ledger for a
// retail receipt (Dr the resolved cash/bank account, Cr Sales Revenue) —
// shared by the Paid-branch settlement and the Deposit-branch receipt in
// updateOrder(), and (with `status: 'Posted'`) by postOrFinalizeTransactionReceipt
// below when no entry exists yet for a transaction. Both updateOrder call
// sites gate the call on `postToLedger === true` themselves and only call it
// for a positive amount; this only adds the ledger side, independent of (and
// not a replacement for) the existing Income & Expense `transactions` row.
// Silently no-ops if the chart of accounts can't resolve both sides, and
// rolls back the header if the lines insert fails. Returns whether the
// posting succeeded — ignored by the two updateOrder call sites (which fire
// this without awaiting, same as before), read by postOrFinalizeTransactionReceipt
// so it can surface a failure to its caller.
// eslint-disable-next-line react-refresh/only-export-components -- plain data helper, not a component; same pattern already accepted for normalizePhone/isRpcMissingError below.
export async function postRetailSaleToLedger({
    txId,
    amount,
    date,
    description,
    depositAccountId,
    type,
    status = 'Draft',
    reference,
    notes,
    orderId,
    payBy,
    currency,
    cod,
    codHolder
}: {
    txId: string;
    amount: number;
    date: string;
    description: string;
    depositAccountId?: string;
    // RCP = Paid-transition receipt, DEP = Deposit receipt — see the two
    // callers below and src/utils/journalEntryNumber.ts.
    type: 'RCP' | 'DEP';
    status?: 'Draft' | 'Posted';
    reference?: string;
    notes?: string;
    // The settled order, when the caller can resolve it: an RCP entry then
    // also books COGS (Dr Cost of Goods Sold, Cr Inventory) for its items.
    orderId?: string;
    // The payment's method/account hint ('Bank', 'Cash', an account name, …)
    // — steers the cash/bank account when no depositAccountId was picked.
    payBy?: string | null;
    // The payment's currency: a riel payment picks a riel account.
    currency?: Currency;
    // The order's money is with the courier (sales.cod_collected): an RCP
    // debits a COD receivable instead of the cash/bank account — 1220 when
    // the stored holder (sales.cod_holder) is the deliveryman, else 1210.
    cod?: boolean;
    codHolder?: string | null;
}): Promise<boolean> {
    return enqueueLedgerPost(async () => {
    try {
        const resolved = await resolveRetailLedgerAccounts(depositAccountId, payBy, currency, type === 'DEP' ? 'Deposit' : 'Paid');
        const { revenueAcc, pool } = resolved;
        const cashAccId = (type === 'RCP' && cod ? codReceiptDebitId(pool, { saleCod: true, holder: codHolder }) : undefined) || resolved.cashAccId;
        if (revenueAcc && cashAccId) {
            // Read before anything is written. Deposits aren't a completed
            // sale yet — COGS books once, on the Paid-transition (RCP) entry.
            const cogs = type === 'RCP' && orderId ? await retailCogsLines(orderId, pool) : null;
            const entryNumber = await nextJournalEntryNumber(type, date);
            const entryPayload: Record<string, unknown> = {
                date,
                description: entryDescription(entryNumber, description) || description,
                reference_id: 'TX-' + txId,
                status
            };
            if (entryNumber) entryPayload.entry_number = entryNumber;
            if (reference !== undefined) entryPayload.reference = reference;
            if (notes !== undefined) entryPayload.notes = notes;
            // entry_number and reference/notes each arrive with their own
            // migration — an instance may be missing one, both, or neither.
            // Strip only the column(s) the error actually names and retry, so
            // a missing entry_number never also drops a valid reference/notes
            // (and vice versa).
            let entry: { id: string } | null | undefined;
            let jeErr: { message?: string } | null | undefined;
            for (let attempt = 0; attempt < 3; attempt++) {
                ({ data: entry, error: jeErr } = await supabase.from('journal_entries')
                    .insert([entryPayload])
                    .select().single());
                if (!jeErr) break;
                const msg = jeErr.message || '';
                let stripped = false;
                if (/entry_number/i.test(msg) && 'entry_number' in entryPayload) { delete entryPayload.entry_number; stripped = true; }
                if (/reference|notes/i.test(msg) && ('reference' in entryPayload || 'notes' in entryPayload)) { delete entryPayload.reference; delete entryPayload.notes; stripped = true; }
                if (!stripped) break;
            }
            if (jeErr && /status/i.test(jeErr.message || '')) {
                console.warn('Posted the payment, but this instance needs migrations/add_entry_status.sql to also post it as a journal entry');
                return false;
            } else if (jeErr || !entry) {
                console.error('Failed to create journal entry for payment:', jeErr);
                return false;
            } else {
                const { error: lErr } = await insertJournalLines([
                    { journal_entry_id: entry.id, account_id: cashAccId, debit: amount, credit: 0, description: `${type === 'DEP' ? 'Deposit' : 'Receipt'} — ${description}` },
                    { journal_entry_id: entry.id, account_id: revenueAcc.id, debit: 0, credit: amount, description: `Sales — ${description}` },
                    ...(cogs || []).map(l => ({ journal_entry_id: entry.id, ...l })),
                ]);
                if (lErr) {
                    console.error('Failed to create journal entry lines for payment:', lErr);
                    await supabase.from('journal_entries').delete().eq('id', entry.id);
                    return false;
                }
                if (cogs && orderId) await recordRetailCogsBooked(orderId, cogs[0].debit);
                return true;
            }
        }
        return false;
    } catch (jeCatchErr) {
        if (jeCatchErr instanceof CogsReadError) throw jeCatchErr;
        console.error('Failed to post journal entry for retail payment:', jeCatchErr);
        return false;
    }
    });
}

// Finalizes a specific transaction's journal entry as Posted — used by the
// Customer Payment page's "Post Now" action. Unlike postRetailSaleToLedger
// (always called from updateOrder, always a brand-new entry), this first
// checks whether a journal entry already exists for the transaction
// (reference_id === 'TX-' + txId):
//   - If a Draft one exists, its lines are replaced and its date/description/status
//     (and reference/notes, where those columns exist) are updated to
//     'Posted' — its entry_number is left untouched.
//   - If none exists, a fresh already-Posted entry is created via
//     postRetailSaleToLedger (status: 'Posted'), same as a brand-new receipt.
// This only touches journal_entries/journal_entry_lines — it never calls
// updateOrder and never inserts into `transactions`. Throws on failure (the
// caller — CustomerPayment.tsx — is expected to catch it and show a toast;
// unlike postRetailSaleToLedger, this is a user-initiated action with a
// visible result, so a silent console-only failure would leave the UI
// looking like nothing happened).
// eslint-disable-next-line react-refresh/only-export-components -- plain data helper, not a component; same pattern already accepted for normalizePhone/isRpcMissingError below.
export async function postOrFinalizeTransactionReceipt({
    txId,
    amount,
    date,
    description,
    depositAccountId,
    type,
    reference,
    notes,
    orderId,
    payBy,
    money
}: {
    txId: string;
    amount: number;
    date: string;
    description: string;
    depositAccountId?: string;
    type: 'RCP' | 'DEP';
    reference?: string;
    notes?: string;
    // The settled order, when known — an RCP posting then also books COGS.
    orderId?: string;
    // Method/account hint for the cash/bank side when no explicit account was picked.
    payBy?: string | null;
    // The row's riel details: the account pick follows its currency and the
    // entry is tagged with them.
    money?: MoneyMeta | null;
}): Promise<void> {
    const currency = money?.currency;
    // select('*') so status is read where that column exists without failing where it doesn't.
    const { data: existing, error: findErr } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('reference_id', 'TX-' + txId)
        .limit(1)
        .maybeSingle();
    if (findErr) throw findErr;
    // Never rewrite a finalized entry; a missing status counts as Posted, same as the page.
    if (existing && (existing as { status?: string }).status !== 'Draft') {
        throw new Error(tNow('ui.store.ledger.alreadyPosted'));
    }

    if (existing) {
        // Resolve the accounts (and COGS) BEFORE touching any existing lines —
        // if this fails, the entry's current (valid) lines must be left
        // untouched rather than deleted with nothing to replace them.
        const resolved = await resolveRetailLedgerAccounts(depositAccountId, payBy, currency, type === 'DEP' ? 'Deposit' : 'Paid');
        const { revenueAcc, pool } = resolved;
        if (!revenueAcc || !resolved.cashAccId) {
            throw new Error(tNow('ui.store.ledger.noAccounts'));
        }
        // select('*') so each line's description rides along where that column
        // exists, without failing where it doesn't.
        const { data: oldLines, error: oldErr } = await supabase.from('journal_entry_lines')
            .select('*').eq('journal_entry_id', existing.id);
        if (oldErr) throw oldErr;
        // A COD receipt keeps its 1210 debit (see codReceiptDebitId); any
        // other keeps the account the user picked.
        const oldDebitAccountIds = (oldLines || []).filter(l => Number(l.debit) > 0).map(l => String(l.account_id));
        const cashAccId = (type === 'RCP' ? codReceiptDebitId(pool, { oldDebitAccountIds }) : undefined) || resolved.cashAccId;
        // Every old line that isn't the cash debit or the revenue credit being
        // replaced: the COGS pair the auto-posted draft carries. COGS is
        // frozen once booked, so a draft that has its pair keeps it exactly
        // (re-pricing it would double-count a ship-time ORD-…-COGS-ADJ and
        // break what the order's lines record as booked); only a draft
        // without one gets it now, at FIFO.
        const accById = new Map(pool.map(a => [a.id, a]));
        const oldCogsSide = (oldLines || []).filter(l => {
            const a = accById.get(l.account_id);
            if (!a) return false;
            if (a.account_type === 'Revenue') return false;
            // The money side: cash/bank, or 1210 COD receivable when the
            // courier collected it (never a COGS line to preserve).
            if (isCashBankAccount(a) || (a.account_type === 'Asset' && isCodReceivableAccount(a))) return false;
            return true;
        });
        const cogs = oldCogsSide.length === 0 && type === 'RCP' && orderId ? await retailCogsLines(orderId, pool) : null;
        const preserved = cogs ? [] : oldCogsSide;

        const { error: delErr } = await supabase.from('journal_entry_lines').delete().eq('journal_entry_id', existing.id);
        if (delErr) throw delErr;

        const { error: lErr } = await insertJournalLines([
            { journal_entry_id: existing.id, account_id: cashAccId, debit: amount, credit: 0, description: `${type === 'DEP' ? 'Deposit' : 'Receipt'} — ${description}` },
            { journal_entry_id: existing.id, account_id: revenueAcc.id, debit: 0, credit: amount, description: `Sales — ${description}` },
            ...(cogs || preserved).map(l => ({ journal_entry_id: existing.id, account_id: l.account_id, debit: l.debit, credit: l.credit, description: (l as { description?: string }).description || undefined })),
        ]);
        if (lErr) throw lErr;
        if (cogs && orderId) await recordRetailCogsBooked(orderId, cogs[0].debit);

        // reference/notes and status each need their own migration and may be
        // missing independently — strip only the column(s) the error actually
        // names and retry, so one missing column never also drops another,
        // still-valid one.
        const attemptPayload: Record<string, unknown> = {
            date,
            // Keep the entry's existing number in the rebuilt description —
            // the caller only hands over the counterparty name.
            description: entryDescription((existing as { entry_number?: string }).entry_number, description) || description,
            status: 'Posted'
        };
        if (reference !== undefined) attemptPayload.reference = reference;
        if (notes !== undefined) attemptPayload.notes = notes;
        let updErr: { message?: string } | null | undefined;
        let statusDropped = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            ({ error: updErr } = await supabase.from('journal_entries').update(attemptPayload).eq('id', existing.id));
            if (!updErr) break;
            const msg = updErr.message || '';
            let stripped = false;
            if (/reference|notes/i.test(msg) && ('reference' in attemptPayload || 'notes' in attemptPayload)) { delete attemptPayload.reference; delete attemptPayload.notes; stripped = true; }
            if (/status/i.test(msg) && 'status' in attemptPayload) { delete attemptPayload.status; statusDropped = true; stripped = true; }
            if (!stripped) break;
        }
        if (updErr) throw updErr;
        if (statusDropped) console.warn('Finalized the receipt, but this instance needs migrations/add_entry_status.sql to mark it Posted');
    } else {
        // No Draft yet (e.g. a checkout-born or Payment Tracking Paid): the
        // order's stored COD flag decides whether the receipt debits a COD
        // receivable, and its stored holder which one (1210 / 1220).
        let cod = false;
        let codHolder: string | undefined;
        if (type === 'RCP' && orderId) {
            let { data: sale, error: codErr } = await supabase.from('sales').select('cod_collected, cod_holder').eq('id', orderId).maybeSingle();
            if (codErr && /cod_holder/i.test(codErr.message || '')) {
                // A store that hasn't run the cod_holder migration yet.
                ({ data: sale, error: codErr } = await supabase.from('sales').select('cod_collected').eq('id', orderId).maybeSingle());
            }
            // Fail closed: a Posted entry cannot be re-posted, so guessing
            // "not COD" on a failed read could leave the receipt on the bank.
            if (codErr) throw codErr;
            const row = sale as { cod_collected?: boolean | null; cod_holder?: string | null } | null;
            cod = row?.cod_collected === true;
            codHolder = row?.cod_holder || undefined;
        }
        const ok = await postRetailSaleToLedger({ txId, amount, date, description, depositAccountId, type, status: 'Posted', reference, notes, orderId, payBy, currency, cod, codHolder });
        if (!ok) {
            throw new Error(tNow('ui.store.ledger.postFailed'));
        }
    }

    if (money?.currency === 'KHR') await tagRows('journal_entries', { referenceIds: ['TX-' + txId] }, money);

    // A deposit that covered the whole order never gets an RCP row to carry
    // COGS — posting that deposit IS the sale's finalization, so book the cost
    // side alongside it (deduped per order by its ORD-…-COGS reference).
    if (type === 'DEP' && orderId) {
        try {
            const { data: sale } = await supabase.from('sales')
                .select('payment_status, total, deposit_amount').eq('id', orderId).maybeSingle();
            if (sale && sale.payment_status === 'Paid' && Number(sale.total) > 0 && Number(sale.deposit_amount) >= Number(sale.total)) {
                await postRetailCogsOnlyEntry(orderId, date, `${description} · cost of goods sold`, 'Posted');
            }
        } catch (e) {
            if (e instanceof CogsReadError) throw new Error(tNow('ui.store.ledger.depositCogsFailed', { error: e.message }));
            console.error('Could not check whether the deposit covered the order:', e);
        }
    }
}

const getLocalYYYYMMDD = () => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

// Digits-only phone comparison: blocklist entries and order snapshots carry
// mixed formats ('012 345 678', '+855 12…', Excel imports without the leading
// zero), so an exact-string match let blocked customers slip through.
export const normalizePhone = (v: any): string => String(v ?? '').replace(/\D/g, '');

// True only for "the function does not exist" (migration not applied yet) —
// network blips and server errors must NOT be treated as a missing migration.
export const isRpcMissingError = (err: any): boolean => {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    return code === 'PGRST202' || code === '42883' || /could not find the function/i.test(msg);
};

// Statuses where the stock is already gone: moving Shipped -> Delivered stays
// "consumed", so nothing is restored. The stock rules for each status change
// (what deducts, what restores, which stock-out records are written) live in
// the database: set_order_shipping_status in migrations/add_order_status_function.sql.
const isStockConsumed = (status: string) => ['Shipped', 'Delivered'].includes(status);

// Statuses where this order's goods are counted out of stock: shipped, delivered,
// or on their way back (Returned keeps them out until Restock brings them in).
// Same rule as order_status_holds_stock in the migration.
const holdsOrderStock = (status: string) => isStockConsumed(status) || status === 'Returned';

const ORDER_FUNCTIONS_MISSING_MESSAGE = () => tNow('ui.store.order.statusFunctionsMissing');

// On a store without set_product_stock (FIFO costing not set up yet: its
// count, true-up and pool rebuild come first) the Adjust Stock page still
// saves and posts adjustments, so the message sends the user there.
const SET_STOCK_MISSING_MESSAGE = () => tNow('ui.store.product.setStockMissing');

const ORDER_PAYMENT_FUNCTIONS_MISSING_MESSAGE = () => tNow('ui.store.order.paymentFunctionsMissing');

// Statuses that only make sense once the goods have physically left: you cannot deliver
// or receive a return for something that was never shipped.
//
// Both also drive stock accounting on delete — deleteOrders restocks Shipped/Delivered/
// Returned orders — so an order reaching 'Returned' straight from 'Pending' would credit
// stock on deletion that was never deducted in the first place.
const POST_DISPATCH_STATUSES = ['Delivered', 'Returned'];

// 'Shipped' is the valid predecessor for both. 'Returned' and 'Delivered' may also be
// entered from each other — a customer can return goods after receiving them, and each
// is the correction path when the other was picked by mistake. Stock stays consistent
// either way: both states have stock counted out (a restocked order sits at 'ReStock',
// not 'Returned'), and restocking only happens through the Restock flow
// (bulkRestockOrders, which every Returned -> ReStock change runs).
const canEnterPostDispatch = (currentStatus: string, targetStatus?: string) =>
    currentStatus === 'Shipped' ||
    (targetStatus === 'Returned' && currentStatus === 'Delivered') ||
    (targetStatus === 'Delivered' && currentStatus === 'Returned');

const POST_DISPATCH_BLOCKED_MESSAGE = (currentStatus: string, targetStatus: string) =>
    tNow('ui.store.order.postDispatchBlocked', { current: orderStatusText(currentStatus), target: orderStatusText(targetStatus) });

// Admins may force a transition the rule above rejects — but with eyes open: the
// confirm spells out that a forced jump is a status-only change, so any stock the
// skipped Shipped step would have counted out stays untouched.
const ADMIN_FORCE_STATUS_MESSAGE = (currentStatus: string, targetStatus: string) =>
    tNow('ui.store.order.adminForceStatus', { current: orderStatusText(currentStatus), target: orderStatusText(targetStatus) });

// Exported (not just the hook) so a dev-only preview harness can supply a
// mock value directly via <StoreContext.Provider> without pulling in the
// real provider's Supabase wiring — see src/dev/*-preview.tsx.
export const StoreContext = createContext<StoreContextType | undefined>(undefined);

// Initial Dummy Data


// ─── Boot snapshot (stale-while-revalidate) ────────────────────────────────
// The last successful load's slow-changing tables, kept in localStorage so a
// reopen on a slow connection paints a working UI (login user list, sidebar,
// config, catalogue) immediately instead of a full-screen "Loading..." while
// ~10 queries crawl. refreshData still runs on boot and overwrites all of it;
// fast-changing tables (sales, transactions, restocks, customers) are NOT
// snapshotted — pages fetch those themselves and show their own loaders.
const BOOT_SNAPSHOT_KEY = 'pos_boot_snapshot_v1';
// Proof of login minted by login_with_pin (add_auth_guards.sql). Its own key —
// not a field on the currentUser blob — so the refresh revalidation's
// localStorage rewrites of currentUser can never drop it.
const SESSION_TOKEN_KEY = 'pos_session_token_v1';
// In-memory copy of the minted session token. On a kiosk browser with full or
// blocked storage, localStorage.setItem throws: without this fallback such a
// terminal would log in fine and then be logged out on its next refresh
// (verify_session with an empty token is a definitive "no"), a login loop.
// It is a fallback only — a reload still needs the localStorage copy.
let inMemorySessionToken: string | null = null;

interface BootSnapshot {
    url: string;               // Supabase instance the data came from
    savedAt: string;
    products: Product[];
    users: User[];
    warehouses: Warehouse[];
    warehouseStock: WarehouseStock[];
    config: ConfigState;
}

const loadBootSnapshot = (): BootSnapshot | null => {
    try {
        const raw = localStorage.getItem(BOOT_SNAPSHOT_KEY);
        if (!raw) return null;
        const snap = JSON.parse(raw) as BootSnapshot;
        // A snapshot from another instance (dev .env switch) must not leak in.
        if (!snap || snap.url !== import.meta.env.VITE_SUPABASE_URL) return null;
        if (!Array.isArray(snap.products) || !Array.isArray(snap.users) || typeof snap.config !== 'object' || !snap.config) return null;
        return snap;
    } catch {
        try { localStorage.removeItem(BOOT_SNAPSHOT_KEY); } catch { /* ignore */ }
        return null;
    }
};

const bootSnapshot = loadBootSnapshot();

export const StoreProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [products, setProducts] = useState<Product[]>(bootSnapshot?.products ?? []);
    const [sales, setSales] = useState<Sale[]>([]);
    const [restocks, setRestocks] = useState<Restock[]>([]);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [customers, setCustomers] = useState<Customer[]>([]);
    const [users, setUsers] = useState<User[]>(bootSnapshot?.users ?? []); // Added users state
    const [warehouses, setWarehouses] = useState<Warehouse[]>(bootSnapshot?.warehouses ?? []);
    const [warehouseStock, setWarehouseStock] = useState<WarehouseStock[]>(bootSnapshot?.warehouseStock ?? []);
    // With a snapshot the app renders immediately (stale data, refreshing in
    // the background); without one the original full-screen gate applies.
    const [isLoading, setIsLoading] = useState(!bootSnapshot);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [hasMoreOrders, setHasMoreOrders] = useState(true);
    const [productsUpdatedAt, setProductsUpdatedAt] = useState<number>(Date.now());
    const [salesUpdatedAt, setSalesUpdatedAt] = useState<number>(Date.now());
    const [pinnedOrderColumns, setPinnedOrderColumns] = useState<string[]>([]);
    const [config, setConfig] = useState<ConfigState>(() => {
        const defaults: ConfigState = {
        shippingCompanies: ['J&T', 'VET', 'JS Express', 'D2D'],
        salesmen: ['Sokheng', 'Thida'],
        categories: ['Portable', 'PartyBox'],
        pages: ['Chantha Sound'],
        customerCare: ['Chantha'],
        paymentMethods: ['Cash', 'QR'],
        cities: [
            'រាជធានីភ្នំពេញ',
            'ខេត្តបន្ទាយមានជ័យ',
            'ខេត្តបាត់ដំបង',
            'ខេត្តកំពង់ចាម',
            'ខេត្តកំពង់ឆ្នាំង',
            'ខេត្តកំពង់ស្ពឺ',
            'ខេត្តកំពង់ធំ',
            'ខេត្តកំពត',
            'ខេត្តកណ្តាល',
            'ខេត្តកោះកុង',
            'ខេត្តក្រចេះ',
            'ខេត្តមណ្ឌលគិរី',
            'ខេត្តព្រះវិហារ',
            'ខេត្តព្រៃវែង',
            'ខេត្តពោធិ៍សាត់',
            'ខេត្តរតនគិរី',
            'ខេត្តសៀមរាប',
            'ខេត្តព្រះសីហនុ',
            'ខេត្តស្ទឹងត្រែង',
            'ខេត្តស្វាយរៀង',
            'ខេត្តតាកែវ',
            'ខេត្តឧត្តរមានជ័យ',
            'ខេត្តកែប',
            'ខេត្តប៉ៃលិន',
            'ខេត្តត្បូងឃ្មុំ'
        ],
        pinnedProducts: [],
        pinnedOrderColumns: [],
        users: [],
        roles: [],
        storeAddress: '123 Speaker Ave, Audio City',
        storeName: 'Romdoul Store Main',
        email: 'contact@romdoulstore.com',
        phone: '+1 (555) 123-4567',
        timezone: 'Asia/Phnom_Penh',
        taxRate: 0,
        currency: 'USD ($)',
        khrExchangeRate: 4100,
        logo: '',
        telegramBotToken: '',
        telegramChatId: '',
        telegramConfigs: []
        };
        // Snapshot spread over the defaults, so fields added to ConfigState
        // after a snapshot was saved still get their default values.
        return bootSnapshot?.config ? { ...defaults, ...bootSnapshot.config } : defaults;
    });



    // Authentication
    const [currentUser, setCurrentUser] = useState<User | null>(() => {
        // Guarded: a corrupt localStorage value must not crash-loop the whole
        // app at the very first render (the error boundary's only offer is
        // Reload, which would just re-parse the same bad value forever).
        try {
            const saved = localStorage.getItem('currentUser');
            return saved ? JSON.parse(saved) : null;
        } catch {
            localStorage.removeItem('currentUser');
            return null;
        }
    });
    // Live view of the session for async completions: a refresh that was
    // in flight across a logout/user switch must not act on the old session.
    const currentUserRef = useRef(currentUser);
    currentUserRef.current = currentUser;

    // APP-2: true only once the config on screen is the store's REAL config —
    // loaded from the database, or freshly created after the database
    // confirmed there was none. While false, the state above may be nothing
    // but factory defaults (a boot snapshot also starts false: it is real but
    // possibly stale, and the first edit re-reads before writing anyway).
    const configLoadedRef = useRef(false);
    // Whether update_app_config (migrations/add_config_functions.sql) exists
    // in this store's database: unknown until the first write probes it.
    const configRpcReadyRef = useRef<boolean | null>(null);

    const login = async (pin: string, userId?: string): Promise<boolean> => {
        const safePin = String(pin).trim();
        if (!safePin) return false;

        let user: User | undefined;
        // Minted by login_with_pin (add_auth_guards.sql): proof this terminal
        // really logged in, re-checked via verify_session on every refresh. A
        // store that hasn't run that migration yet keeps today's behaviour.
        let sessionToken: string | null = null;

        // Preferred path: login_with_pin verifies the PIN server-side AND
        // returns a session token (SEC-2 — a forged localStorage blob can't
        // produce one, so the next refresh logs the forger out).
        const { data: minted, error: mintError } = await supabase.rpc('login_with_pin', {
            p_pin: safePin,
            p_user_id: userId || null
        });
        if (!mintError) {
            const row = Array.isArray(minted) ? minted[0] : minted;
            if (row) {
                const known = users.find(u => u.id === row.id);
                user = {
                    ...(known || {}),
                    id: row.id,
                    name: row.name,
                    email: row.email,
                    roleId: row.role_id
                } as User;
                sessionToken = row.session_token || null;
            }
            if (user) return finishLogin(user, sessionToken);
            return false;
        }
        if (!isRpcMissingError(mintError)) {
            // Real failure (network blip, server error) — see the matching
            // branch below. Never reported as a wrong password.
            console.error('login_with_pin failed:', mintError);
            throw new Error(tNow('ui.store.auth.verifyFailed'));
        }

        // add_auth_guards.sql not applied yet: fall back to check_pin (no
        // session token — refreshes behave exactly as before the migration).
        const { data: matched, error: rpcError } = await supabase.rpc('check_pin', {
            p_pin: safePin,
            p_user_id: userId || null
        });
        if (!rpcError) {
            const row = Array.isArray(matched) ? matched[0] : matched;
            if (row) {
                const known = users.find(u => u.id === row.id);
                user = {
                    ...(known || {}),
                    id: row.id,
                    name: row.name,
                    email: row.email,
                    roleId: row.role_id
                } as User;
            }
        } else if (isRpcMissingError(rpcError)) {
            // secure_pin_check.sql not applied yet: fall back to the legacy
            // client-side comparison via a one-off read. This path dies the
            // moment the migration runs (the pin column read is then rejected
            // and the RPC exists).
            console.warn('check_pin RPC unavailable, using legacy login:', rpcError.message);
            const { data: legacyUsers } = await supabase.from('users').select('id, name, email, role_id, pin');
            const hit = (legacyUsers || []).find((u: any) =>
                String(u.pin || '').trim() === safePin && (!userId || u.id === userId)
            );
            if (hit) {
                user = { id: hit.id, name: hit.name, email: hit.email, roleId: hit.role_id } as User;
            }
        } else {
            // A real failure (network blip, server error) — never report it as a
            // wrong password. The Login page's catch shows its own message.
            console.error('check_pin failed:', rpcError);
            throw new Error(tNow('ui.store.auth.verifyFailed'));
        }

        if (user) return finishLogin(user, sessionToken);
        return false;
    };

    // Shared tail of both login paths. Note: the stored snapshot never
    // contains the PIN; the session token lives under its own key so the
    // refresh revalidation's currentUser rewrites can never drop it.
    const finishLogin = (user: User, sessionToken: string | null): true => {
        setCurrentUser(user);
        localStorage.setItem('currentUser', JSON.stringify(user));
        inMemorySessionToken = sessionToken;
        setSessionAuth(user.id, sessionToken); // SEC-1: guarded RPCs attach this session
        // A fresh login is the natural moment to forget stale "this function
        // is unguarded" probe verdicts (the store may have migrated since).
        resetGuardedSignatureCache();
        try {
            if (sessionToken) localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
            else localStorage.removeItem(SESSION_TOKEN_KEY); // legacy path: no stale token from a previous user
        } catch { /* storage full/blocked — the in-memory copy above keeps this session verifiable until reload */ }
        dispatchActivity({ action: 'user_login', description: `${user.name} logged in`, userId: user.id, userName: user.name });
        return true;
    };

    const logout = () => {
        // Best-effort server-side revocation: without it the token's hash
        // stays valid in users.session_tokens until 8 further logins rotate it
        // out, so a copied token could revive the session after a visible
        // logout. Fire-and-forget — a missing RPC (store not migrated) or a
        // network blip must never block logging out locally.
        const userId = currentUser?.id;
        let token: string | null = null;
        try { token = localStorage.getItem(SESSION_TOKEN_KEY); } catch { /* fall through */ }
        if (!token) token = inMemorySessionToken;
        if (userId && token) {
            void supabase.rpc('revoke_session', { p_user_id: userId, p_token: token })
                .then(() => undefined, () => undefined);
        }
        inMemorySessionToken = null;
        setSessionAuth(null, null);
        setCurrentUser(null);
        localStorage.removeItem('currentUser');
        try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch { /* ignore */ }
    };

    // SEC-2: re-verify the persisted session against the server-minted token.
    // Only ever logs out on a definitive "no" from verify_session:
    //   * RPC missing (migration not applied) → keep today's behaviour;
    //   * network/server error → never log out on a blip;
    //   * FALSE → the token is wrong or missing (forged/stale localStorage,
    //     or a login that predates add_auth_guards.sql) → this terminal is out.
    const verifyStoredSession = async (userId: string) => {
        let token = '';
        try { token = localStorage.getItem(SESSION_TOKEN_KEY) || ''; } catch { /* treated as missing */ }
        if (!token) token = inMemorySessionToken || ''; // storage full/blocked at login time
        try {
            const { data, error } = await supabase.rpc('verify_session', {
                p_user_id: userId,
                p_token: token
            });
            if (error) {
                if (!isRpcMissingError(error)) console.error('verify_session failed:', error);
                return;
            }
            const valid = Array.isArray(data) ? data[0] : data;
            // Only act when THIS user is still the live session (the refresh
            // may have spanned a logout or user switch).
            if (valid === false && currentUserRef.current?.id === userId) {
                inMemorySessionToken = null;
                setSessionAuth(null, null);
                setCurrentUser(null);
                localStorage.removeItem('currentUser');
                try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch { /* ignore */ }
            }
        } catch (e) {
            console.error('verify_session failed:', e);
        }
    };

    // SEC-1: a guarded RPC refused with 'Your session has expired' means this
    // terminal's token is gone from users.session_tokens (revoked, or rotated
    // out by newer logins) — force the same logout verify_session's "no"
    // causes, with the server's own message, so the next PIN entry mints a
    // fresh token. Mount-once; the handler reads live state through refs.
    useEffect(() => {
        registerSessionExpiredHandler((message) => {
            if (!currentUserRef.current) return; // already logged out
            inMemorySessionToken = null;
            setSessionAuth(null, null);
            setCurrentUser(null);
            localStorage.removeItem('currentUser');
            try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch { /* ignore */ }
            alert(message);
        });
        return () => registerSessionExpiredHandler(null);
    }, []);

    const hasPermission = (permission: Permission): boolean => {
        if (!currentUser) {
            // console.warn(`hasPermission check failed for ${permission}: No currentUser`);
            return false;
        }
        // Optimization: Admin always has full permissions, check roleId directly first
        if (currentUser.roleId === 'admin') return true;

        const userRole = (config.roles || []).find(r => r.id === currentUser.roleId);
        if (!userRole) {
            // console.warn(`hasPermission check failed for ${permission}: Role ${currentUser.roleId} not found in config`);
            return false;
        }

        // Redundant safely check inside role (though optimization above catches it)
        if (userRole.id === 'admin') return true;
        
        const hasPerm = userRole.permissions.includes(permission);
        if (!hasPerm && (permission === 'create_orders' || permission === 'manage_orders' || permission === 'process_sales')) {
            console.warn(`hasPermission check failed for ${permission}: Role ${userRole.name} does not have it. Current permissions:`, userRole.permissions);
        }
        return hasPerm;
    };

    const loadMoreOrders = async () => {
        if (isLoadingMore || !hasMoreOrders) return;
        setIsLoadingMore(true);
        try {
            const currentCount = sales.length;
            const { data, error } = await supabase
                .from('sales')
                .select('*, items:sale_items(id, sale_id, product_id, name, price, quantity)')
                .order('date', { ascending: false })
                .range(currentCount, currentCount + 49);

            if (error) throw error;
            if (data && data.length > 0) {
                const mappedSales = data.map(mapSaleEntity);
                setSales(prev => {
                    // Prevent duplicates just in case
                    const existingIds = new Set(prev.map(s => s.id));
                    const newUniqueSales = mappedSales.filter(s => !existingIds.has(s.id));
                    return [...prev, ...newUniqueSales];
                });
                if (data.length < 50) {
                    setHasMoreOrders(false);
                }
            } else {
                setHasMoreOrders(false);
            }
        } catch (e) {
            console.error('Failed to load more orders:', e);
        } finally {
            setIsLoadingMore(false);
        }
    };

    // Initial Fetch
    const refreshData = async (silent = false) => {
        if (!silent) setIsLoading(true);
        try {
            const fetchAllSales = async () => {
                const { data, error } = await supabase
                    .from('sales')
                    .select('*, items:sale_items(id, sale_id, product_id, name, price, quantity)')
                    .order('date', { ascending: false })
                    .limit(50);

                return { data: data || [], error };
            };

            // Products and warehouse_stock are summed and looked up everywhere
            // (stock totals, per-warehouse availability), so both are paged past
            // PostgREST's ~1000-row cap — soft-deleted products are still in the
            // query and eat into any single page, and warehouse_stock grows as
            // products x warehouses. Wrapped to the { data, error } result shape
            // the blocks below expect.
            const fetchAllProductsRows = async () => {
                const baseCols = 'id, name, model, sku, price, purchase_cost, stock, category, low_stock_threshold, image, invoice_number, supplier, created_at, is_active';
                const load = (cols: string) => fetchAll((from, to) => supabase
                    .from('products')
                    .select(cols)
                    // created_at ties are possible — the unique id breaks them.
                    .order('created_at', { ascending: false })
                    .order('id', { ascending: true })
                    .range(from, to), 1000, { label: 'StoreContext.refreshData products' });
                try {
                    try {
                        return { data: await load(`${baseCols}, inactive`), error: null };
                    } catch (error) {
                        // Store without add_product_inactive.sql yet: every
                        // product reads as active.
                        if (!isMissingColumnError(error, 'inactive')) throw error;
                        return { data: await load(baseCols), error: null };
                    }
                } catch (error) { return { data: null, error }; }
            };
            const fetchAllCustomers = async () => {
                try {
                    // Paged: customers grow with every new retail buyer, and the
                    // POS customer picker and checkout's existing-customer lookup
                    // read this list — past the ~1000-row cap an unpaged read
                    // would silently drop older customers (live counts were 0 at
                    // the time of this change; paged anyway so growth can't
                    // reintroduce the bug).
                    const data = await fetchAll((from, to) => supabase
                        .from('customers')
                        // All customer detail fields, not just id/name/phone: the checkout
                        // form saves email/address/city/platform/page, and a narrower select
                        // would silently drop them from the in-memory store on every reload.
                        .select('id, name, phone, email, address, city, platform, page')
                        .order('id', { ascending: true })
                        .range(from, to), 1000, { label: 'StoreContext.refreshData customers' });
                    return { data, error: null };
                } catch (error) { return { data: null, error }; }
            };
            const fetchAllWarehouseStock = async () => {
                try {
                    const data = await fetchAll((from, to) => supabase
                        .from('warehouse_stock')
                        .select('*')
                        .order('id', { ascending: true })
                        .range(from, to), 1000, { label: 'StoreContext.refreshData warehouse_stock' });
                    return { data, error: null };
                } catch (error) { return { data: null, error }; }
            };

            // Fetch core data.
            const [productsResult, customersResult, salesResult, configResult, usersResult, restocksResult, transactionsResult, telegramConfigsResult, warehousesResult, warehouseStockResult] = await Promise.all([
                fetchAllProductsRows(),
                fetchAllCustomers(),
                fetchAllSales(),
                supabase.from('app_config').select('data').eq('id', 1).single(),
                // Explicit columns — never the pin. PINs are verified server-side
                // (check_pin RPC) and must not be downloaded to the browser.
                supabase.from('users').select('id, name, email, role_id, created_at, base_salary, daily_target, weekly_target, monthly_target'),
                supabase.from('restocks').select('*').order('date', { ascending: false }).limit(50),
                supabase.from('transactions').select('*').order('date', { ascending: false }).limit(50),
                supabase.from('telegram_notifications').select('*'),
                supabase.from('warehouses').select('*').order('created_at', { ascending: true }),
                fetchAllWarehouseStock()
            ]);

            // Surface fetch failures. PostgREST reports these on `.error` instead of
            // throwing, so they never reach the catch below — and because each block
            // below is guarded by `if (result.data)`, a failed query silently leaves
            // its list empty. A single unknown column drops the whole table this way.
            const fetchResults: Array<[string, { error: unknown }]> = [
                ['products', productsResult],
                ['customers', customersResult],
                ['sales', salesResult],
                ['app_config', configResult],
                ['users', usersResult],
                ['restocks', restocksResult],
                ['transactions', transactionsResult],
                ['telegram_notifications', telegramConfigsResult],
                ['warehouses', warehousesResult],
                ['warehouse_stock', warehouseStockResult],
            ];
            for (const [table, result] of fetchResults) {
                if (result.error) {
                    const message = (result.error as { message?: string }).message ?? result.error;
                    console.error(`Failed to fetch "${table}":`, message);
                }
            }

            // Products
            if (productsResult.data) {
                setProducts(productsResult.data
                    .filter((p: any) => p.is_active !== false)
                    .map((p: any) => ({
                    ...p,
                    isActive: p.is_active ?? true,
                    inactive: p.inactive === true,
                    lowStockThreshold: p.low_stock_threshold || p.lowStockThreshold || 5,
                    stock: Number(p.stock),
                    price: Number(p.price),
                    purchaseCost: Number(p.purchase_cost || 0),
                    sku: p.sku || '',
                    invoiceNumber: p.invoice_number,
                    supplier: p.supplier,
                    createdAt: p.created_at
                })));
            }

            // Warehouses
            if (warehousesResult.data) {
                setWarehouses(warehousesResult.data.map((w: any) => ({
                    ...w,
                    createdAt: w.created_at,
                    updatedAt: w.updated_at
                })));
            }

            if (warehouseStockResult.data) {
                setWarehouseStock(warehouseStockResult.data.map((ws: any) => ({
                    ...ws,
                    warehouseId: ws.warehouse_id,
                    productId: ws.product_id,
                    createdAt: ws.created_at,
                    updatedAt: ws.updated_at
                })));
            }

            // Customers
            if (customersResult.data) setCustomers(customersResult.data);

            // Sales
            if (salesResult.data) {
                // Map DB structure to App structure
                const mappedSales: Sale[] = salesResult.data.map(mapSaleEntity);
                setSales(mappedSales);

                // Apply sort if config is ready (But config is fetched in parallel, so we might need useEffect or dependency)
                // Actually, we can just sort here if accessing configResult directly
                if (configResult.data?.data?.salesOrder) {
                    const orderMap = new Map(configResult.data.data.salesOrder.map((id: string, index: number) => [id, index]));
                    mappedSales.sort((a, b) => {
                        const indexA = orderMap.has(a.id) ? orderMap.get(a.id)! : -1;
                        const indexB = orderMap.has(b.id) ? orderMap.get(b.id)! : -1;

                        // If both have index, sort by index
                        if (indexA !== -1 && indexB !== -1) return (indexA as number) - (indexB as number);

                        // If one has index (it's manually ordered), it goes ? 
                        // Actually, un-ordered items (new ones?) should probably go to top or bottom.
                        // Let's say -1 (not found) means "new" -> Top.

                        if (indexA === -1 && indexB !== -1) return -1; // A is new, A comes first
                        if (indexA !== -1 && indexB === -1) return 1; // B is new, B comes first

                        // If neither has index, sort by date desc (default)
                        return ((new Date(b.date).getTime() || 0) as any) - ((new Date(a.date).getTime() || 0) as any);
                    });
                    setSales(mappedSales);
                }
                setHasMoreOrders(mappedSales.length >= 50);
            }

            // Restocks
            if (restocksResult.data) {
                setRestocks(restocksResult.data.map((r: any) => ({
                    id: r.id,
                    productId: r.product_id,
                    quantity: Number(r.quantity),
                    cost: Number(r.cost),
                    date: r.date,
                    addedBy: r.added_by,
                    note: r.note
                })));
            }

            // Transactions
            if (transactionsResult && transactionsResult.data) {
                setTransactions(transactionsResult.data);
            }

            // Users (PINs deliberately never leave the database — see login()).
            if (usersResult.data) {
                setUsers(usersResult.data.map((u: any) => ({
                    id: u.id,
                    name: u.name,
                    email: u.email,
                    roleId: u.role_id, // Map snake_case to camelCase
                    baseSalary: Number(u.base_salary) || 0,
                    dailyTarget: Number(u.daily_target) || 0,
                    weeklyTarget: Number(u.weekly_target) || 0,
                    monthlyTarget: Number(u.monthly_target) || 0
                })));

                // Revalidate the persisted session against the fresh users table:
                // a deleted account is logged out; a renamed or demoted/promoted
                // one gets its fresh role immediately instead of keeping the old
                // localStorage snapshot's access forever. Only runs when the
                // users fetch succeeded, so a network blip can't log anyone out.
                // Reads the LIVE session (ref, not this closure) so a refresh
                // spanning a logout or user switch acts on the current user.
                const liveUser = currentUserRef.current;
                if (liveUser) {
                    // SEC-2: prove this terminal really logged in (a forged
                    // localStorage session has no valid token). Fire-and-forget:
                    // the rest of the refresh never waits on it.
                    void verifyStoredSession(liveUser.id);
                    const freshSelf = usersResult.data.find((u: any) => u.id === liveUser.id);
                    if (!freshSelf) {
                        setCurrentUser(null);
                        localStorage.removeItem('currentUser');
                    } else if (
                        freshSelf.role_id !== liveUser.roleId ||
                        freshSelf.name !== liveUser.name ||
                        (freshSelf.email || '') !== (liveUser.email || '')
                    ) {
                        const updatedSelf = { ...liveUser, roleId: freshSelf.role_id, name: freshSelf.name, email: freshSelf.email };
                        setCurrentUser(updatedSelf);
                        localStorage.setItem('currentUser', JSON.stringify(updatedSelf));
                    }
                }
            }

            // Config
            if (configResult.error) {
                console.error('Config fetch error:', configResult.error);
                if (configResult.error.code === 'PGRST116') {
                    // Initial if no config found in DB
                    const defaultConfig = {
                        shippingCompanies: ['J&T', 'VET', 'JS Express', 'D2D'],
                        salesmen: ['Sokheng', 'Thida'],
                        categories: ['Portable', 'PartyBox'],
                        pages: ['Chantha Sound'],
                        customerCare: ['Chantha'],
                        paymentMethods: ['Cash', 'QR'],
                        cities: [
                            'រាជធានីភ្នំពេញ',
                            'ខេត្តបន្ទាយមានជ័យ',
                            'ខេត្តបាត់ដំបង',
                            'ខេត្តកំពង់ចាម',
                            'ខេត្តកំពង់ឆ្នាំង',
                            'ខេត្តកំពង់ស្ពឺ',
                            'ខេត្តកំពង់ធំ',
                            'ខេត្តកំពត',
                            'ខេត្តកណ្តាល',
                            'ខេត្តកោះកុង',
                            'ខេត្តក្រចេះ',
                            'ខេត្តមណ្ឌលគិរី',
                            'ខេត្តព្រះវិហារ',
                            'ខេត្តព្រៃវែង',
                            'ខេត្តពោធិ៍សាត់',
                            'ខេត្តរតនគិរី',
                            'ខេត្តសៀមរាប',
                            'ខេត្តព្រះសីហនុ',
                            'ខេត្តស្ទឹងត្រែង',
                            'ខេត្តស្វាយរៀង',
                            'ខេត្តតាកែវ',
                            'ខេត្តឧត្តរមានជ័យ',
                            'ខេត្តកែប',
                            'ខេត្តប៉ៃលិន',
                            'ខេត្តត្បូងឃ្មុំ'
                        ],
                        pinnedProducts: [],
                        pinnedOrderColumns: [],
                        salesOrder: [],
                        users: [
                            { id: '1', name: 'Admin', email: 'admin@pos.com', roleId: 'admin', pin: '1234' }
                        ],
                        roles: [
                            {
                                id: 'admin',
                                name: 'Administrator',
                                description: 'Full system access',
                                permissions: ['view_dashboard', 'manage_inventory', 'process_sales', 'view_reports', 'manage_settings', 'manage_users', 'manage_orders', 'create_orders', 'view_orders', 'view_inventory_stock', 'manage_income_expense', 'manage_attendance'] as any[]
                            },
                            {
                                id: 'accountant',
                                name: 'Accountant',
                                description: 'Manage finances and records',
                                permissions: ['view_dashboard', 'view_reports', 'manage_income_expense', 'view_orders'] as any[]
                            },
                            {
                                id: 'store_manager',
                                name: 'Store Manager',
                                description: 'Manage store operations',
                                // SEC-3/SEC-4: manage_users is no longer a Store Manager
                                // default (the live stores had already removed it) — an
                                // admin can still grant it per store.
                                permissions: ['view_dashboard', 'process_sales', 'view_reports', 'manage_orders', 'create_orders', 'view_orders', 'manage_attendance'] as any[]
                            },
                            {
                                id: 'cashier',
                                name: 'Cashier',
                                description: 'Process sales and payments',
                                permissions: ['process_sales', 'view_dashboard', 'create_orders', 'view_orders'] as any[]
                            },
                            {
                                id: 'customer_care',
                                name: 'Customer Care',
                                description: 'Manage support and orders',
                                permissions: ['view_dashboard', 'manage_orders', 'view_orders', 'manage_settings', 'create_orders', 'process_sales'] as any[]
                            },
                            {
                                id: 'salesman',
                                name: 'Salesman',
                                description: 'Sales and order viewing',
                                permissions: ['process_sales', 'view_dashboard', 'manage_orders', 'view_orders', 'create_orders'] as any[]
                            }
                        ],
                        storeAddress: '123 Speaker Ave, Audio City',
                        storeName: 'Romdoul Store Main',
                        email: 'contact@romdoulstore.com',
                        phone: '+1 (555) 123-4567',
                        timezone: 'Asia/Phnom_Penh',
                        taxRate: 0,
                        currency: 'USD ($)',
                        telegramBotToken: '',
                        telegramChatId: '',
                        telegramConfigs: []
                    };
                    setConfig(defaultConfig);
                    let seedErr: { code?: string; message: string } | null =
                        (await supabase.from('app_config').insert({ id: 1, data: defaultConfig })).error;
                    if (seedErr && seedErr.code !== '23505' && /permission denied/i.test(seedErr.message || '')) {
                        // SEC-1: a store that ran add_session_guards.sql revoked
                        // direct app_config writes — seed the defaults through
                        // the guarded merge instead (per-key set ops; the roles
                        // key needs a session, so an un-logged-in terminal still
                        // fails here and simply leaves configLoadedRef false).
                        const seedOps = Object.fromEntries(Object.entries(defaultConfig as unknown as Record<string, unknown>)
                            .map(([k, v]) => [k, { op: 'set', value: v }]));
                        ({ error: seedErr } = await rpcWithSession('update_app_config', { p_ops: seedOps }));
                    }
                    if (!seedErr) {
                        // The database CONFIRMED there is no config row and our
                        // seed landed, so these defaults really are the store's
                        // config now.
                        configLoadedRef.current = true;
                    } else if (seedErr.code === '23505') {
                        // Another terminal inserted the row between our select
                        // and this insert — ITS config is the real one.
                        const { data: raced } = await supabase.from('app_config').select('data').eq('id', 1).single();
                        if (raced?.data && typeof raced.data === 'object') {
                            setConfig(prev => ({ ...prev, ...(raced.data as Record<string, unknown>) } as ConfigState));
                            configLoadedRef.current = true;
                        }
                    } else {
                        // Seed failed (connection/RLS): the defaults on screen
                        // are NOT confirmed — leave configLoadedRef false so any
                        // edit re-reads first (APP-2).
                        console.error('Failed to seed app_config:', seedErr);
                    }
                }
                // If it's another error (e.g. network), do nothing to DB, retain
                // current state fallback — and leave configLoadedRef false, so a
                // settings edit re-reads from the database first instead of
                // treating the factory defaults as the real config (APP-2).
            } else if (configResult.data) {
                const loadedConfig = configResult.data.data;

                // A config row written by hand (or by an older build) can miss
                // whole keys. Every list the UI maps over must exist, or pages
                // crash — e.g. Checkout's "Manage Shipping Companies" hits
                // .includes()/.map() of undefined.
                for (const k of ['shippingCompanies', 'salesmen', 'categories', 'pages', 'customerCare', 'paymentMethods', 'cities', 'customDistricts', 'customCommunes', 'removedDistrictCodes', 'removedCommuneCodes']) {
                    if (!Array.isArray(loadedConfig[k])) loadedConfig[k] = [];
                }

                // Inject telegram configs from their own table
                if (telegramConfigsResult?.data) {
                    loadedConfig.telegramConfigs = telegramConfigsResult.data.map((tc: any) => ({
                        id: tc.id,
                        name: tc.name,
                        botToken: tc.bot_token,
                        chatId: tc.chat_id,
                        triggerStatuses: tc.trigger_statuses || [],
                        messageTemplate: tc.message_template || '',
                        note: tc.note || ''
                    }));
                }

                const needsMigration = !loadedConfig.cities ||
                    loadedConfig.cities.length === 0 ||
                    loadedConfig.cities.includes('Phnom Penh') ||
                    !loadedConfig.cities.includes('រាជធានីភ្នំពេញ') ||
                    !loadedConfig.pinnedProducts ||
                    !loadedConfig.roles ||
                    !(loadedConfig.roles.find((r: Role) => r.id === 'admin')?.permissions?.includes('view_orders')) ||
                    !(loadedConfig.roles.find((r: Role) => r.id === 'admin')?.permissions?.includes('view_inventory_stock')) ||
                    !(loadedConfig.roles.find((r: Role) => r.id === 'admin')?.permissions?.includes('manage_attendance')) ||
                    !loadedConfig.shippingCompanies?.includes('D2D');

                if (needsMigration) {
                    // Re-inject missing cities, but PRESERVE all existing custom roles or custom permissions
                    // Only update the Admin role to ensure it never loses access
                    const updatedRoles = (loadedConfig.roles || []).map((r: Role) => {
                        if (r.id === 'admin') {
                            return {
                                ...r,
                                permissions: Array.from(new Set([
                                    ...r.permissions, 
                                    'view_dashboard', 'manage_inventory', 'process_sales', 'view_reports', 'manage_settings', 'manage_users', 'manage_orders', 'create_orders', 'view_orders', 'view_inventory_stock', 'manage_income_expense', 'manage_attendance', 'manage_payroll'
                                ]))
                            };
                        }
                        return r;
                    });

                    // Add base roles only if they completely don't exist yet
                    const baseRoles = [
                        { id: 'admin', name: 'Administrator', description: 'Full system access', permissions: ['view_dashboard', 'manage_inventory', 'process_sales', 'view_reports', 'manage_settings', 'manage_users', 'manage_orders', 'create_orders', 'view_orders', 'view_inventory_stock', 'manage_income_expense', 'manage_attendance', 'manage_payroll'] },
                        { id: 'accountant', name: 'Accountant', description: 'Manage finances and records', permissions: ['view_dashboard', 'view_reports', 'manage_income_expense', 'view_orders'] },
                        // SEC-3/SEC-4: no manage_users by default (see the seed above).
                        { id: 'store_manager', name: 'Store Manager', description: 'Manage store operations', permissions: ['view_dashboard', 'process_sales', 'view_reports', 'manage_orders', 'create_orders', 'view_orders', 'manage_attendance'] },
                        { id: 'salesman', name: 'Salesman', description: 'Sales and order viewing', permissions: ['process_sales', 'view_dashboard', 'manage_orders', 'view_orders', 'create_orders'] },
                        { id: 'cashier', name: 'Cashier', description: 'Process sales and payments', permissions: ['process_sales', 'view_dashboard', 'create_orders', 'view_orders'] },
                        { id: 'customer_care', name: 'Customer Care', description: 'Manage support and orders', permissions: ['view_dashboard', 'manage_orders', 'view_orders', 'manage_settings', 'create_orders', 'process_sales'] }
                    ];

                    baseRoles.forEach(br => {
                        if (!updatedRoles.find((ur: Role) => ur.id === br.id)) {
                            updatedRoles.push(br as any);
                        }
                    });

                    const updatedConfig = {
                        ...loadedConfig,
                        cities: loadedConfig.cities && loadedConfig.cities.includes('រាជធានីភ្នំពេញ') ? loadedConfig.cities : [
                            'រាជធានីភ្នំពេញ',
                            'ខេត្តបន្ទាយមានជ័យ',
                            'ខេត្តបាត់ដំបង',
                            'ខេត្តកំពង់ចាម',
                            'ខេត្តកំពង់ឆ្នាំង',
                            'ខេត្តកំពង់ស្ពឺ',
                            'ខេត្តកំពង់ធំ',
                            'ខេត្តកំពត',
                            'ខេត្តកណ្តាល',
                            'ខេត្តកោះកុង',
                            'ខេត្តក្រចេះ',
                            'ខេត្តមណ្ឌលគិរី',
                            'ខេត្តព្រះវិហារ',
                            'ខេត្តព្រៃវែង',
                            'ខេត្តពោធិ៍សាត់',
                            'ខេត្តរតនគិរី',
                            'ខេត្តសៀមរាប',
                            'ខេត្តព្រះសីហនុ',
                            'ខេត្តស្ទឹងត្រែង',
                            'ខេត្តស្វាយរៀង',
                            'ខេត្តតាកែវ',
                            'ខេត្តឧត្តរមានជ័យ',
                            'ខេត្តកែប',
                            'ខេត្តប៉ៃលិន',
                            'ខេត្តត្បូងឃ្មុំ'
                        ],
                        pinnedProducts: loadedConfig.pinnedProducts || [],
                        pinnedOrderColumns: loadedConfig.pinnedOrderColumns || [],
                        salesOrder: loadedConfig.salesOrder || [],
                        productOrder: loadedConfig.productOrder || [],
                        shippingCompanies: loadedConfig.shippingCompanies?.includes('D2D') 
                            ? loadedConfig.shippingCompanies 
                            : [...(loadedConfig.shippingCompanies || []), 'D2D'],
                        roles: updatedRoles
                    };
                    setConfig(updatedConfig);
                    configLoadedRef.current = true;
                    // Per-key ops, NOT a whole-blob upsert: this branch used to
                    // write the entire blob on boot (re-opening the APP-1 race
                    // for any edit saved between our select and this write) and
                    // it wrote the injected telegramConfigs — bot tokens — back
                    // into app_config. Each repair is now its own scoped op,
                    // and telegramConfigs is never part of any op.
                    try {
                        const repairs: ConfigOps = {};
                        if (!(loadedConfig.cities || []).includes('រាជធានីភ្នំពេញ')) {
                            repairs.cities = { op: 'set', value: updatedConfig.cities };
                        }
                        for (const k of ['pinnedProducts', 'pinnedOrderColumns', 'salesOrder', 'productOrder'] as const) {
                            if (!Array.isArray(loadedConfig[k])) repairs[k] = { op: 'set', value: [] };
                        }
                        if (!loadedConfig.shippingCompanies?.includes('D2D')) {
                            repairs.shippingCompanies = { op: 'append', items: ['D2D'] };
                        }
                        if (Object.keys(repairs).length > 0) await updateConfigOps(repairs);
                        // roles may need both an append (missing base roles) and
                        // an updateItems (admin permission top-up): two calls,
                        // each additive/scoped, so neither clobbers custom roles.
                        const missingBaseRoles = baseRoles.filter(br => !(loadedConfig.roles || []).find((r: Role) => r.id === br.id));
                        if (missingBaseRoles.length > 0) {
                            await updateConfigOps({ roles: { op: 'append', items: missingBaseRoles, idKey: 'id' } });
                        }
                        const adminBefore = (loadedConfig.roles || []).find((r: Role) => r.id === 'admin');
                        const adminAfter = updatedRoles.find((r: Role) => r.id === 'admin');
                        if (adminBefore && adminAfter && adminAfter.permissions.length !== adminBefore.permissions.length) {
                            await updateConfigOps({ roles: { op: 'updateItems', items: [adminAfter], idKey: 'id' } });
                        }
                    } catch (e) {
                        // Boot must not fail over a repair write; the next boot
                        // will try again.
                        console.error('Boot config repair write failed:', e);
                    }
                } else {
                    setConfig(loadedConfig);
                    configLoadedRef.current = true;
                }
            }
        } catch (error) {
            console.error("Error fetching data:", error);
        } finally {
            if (!silent) setIsLoading(false);
        }
    };

    useEffect(() => {
        // Hydrated from a snapshot → refresh silently in the background
        // (a non-silent refresh would re-raise the full-screen loading gate).
        // Mount-only on purpose: same pattern (and same disable) as the
        // refreshData effect in UserManagement.tsx.
        refreshData(!!bootSnapshot);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Persist the boot snapshot whenever its slow-changing pieces settle, so
    // the NEXT launch paints instantly (see loadBootSnapshot above). Debounced
    // — these states all change together right after refreshData. Guarded by
    // users.length so a failed boot's empty state never overwrites a good
    // snapshot (a store always has at least one user).
    useEffect(() => {
        if (users.length === 0) return;
        const id = setTimeout(() => {
            try {
                const snap: BootSnapshot = {
                    url: import.meta.env.VITE_SUPABASE_URL,
                    savedAt: new Date().toISOString(),
                    // Legacy products can carry multi-MB base64 images; snapshot
                    // them without the blob (the grid shows its placeholder until
                    // the background refresh restores the real image) so the
                    // snapshot stays small. Storage URLs pass through untouched.
                    products: products.map(p => (p.image && p.image.startsWith('data:') ? { ...p, image: '' } : p)),
                    users,
                    warehouses,
                    warehouseStock,
                    config,
                };
                const json = JSON.stringify(snap);
                // localStorage quota is ~5 MB for the whole origin; a snapshot
                // that somehow still ends up huge is not worth evicting other
                // keys for. Normal size is well under 300 KB.
                if (json.length <= 2_000_000) localStorage.setItem(BOOT_SNAPSHOT_KEY, json);
            } catch { /* quota/private mode — the snapshot is only an optimisation */ }
        }, 800);
        return () => clearTimeout(id);
    }, [products, users, warehouses, warehouseStock, config]);

    const customerCare = useMemo(() => {
        const userNames = users
            .filter(u => u.roleId === 'customer_care' || u.roleId === 'admin')
            .map(u => u.name);
        return Array.from(new Set([...userNames, ...(config.customerCare || [])])).filter(Boolean);
    }, [users, config.customerCare]);

    // Merge a config blob the database handed back into local state.
    // telegramConfigs is dropped: those live in their own table (injected by
    // refreshData) and an old blob may still carry a stale legacy copy.
    const absorbServerConfig = (server: Record<string, unknown>) => {
        const { telegramConfigs: _staleBlobCopy, ...rest } = server;
        void _staleBlobCopy;
        setConfig(prev => ({ ...prev, ...rest } as ConfigState));
        configLoadedRef.current = true;
    };

    // Sync Config to DB — per-key operations (audit APP-1). Every settings
    // write used to upsert the ENTIRE blob from this terminal's in-memory
    // copy (re-read only on boot/20-min refresh), silently reverting whatever
    // other terminals had saved since. Now the client sends only the changed
    // keys' operations and the database (update_app_config,
    // migrations/add_config_functions.sql) locks the row and merges them into
    // the STORED value: writers to different keys both win; same-key 'set' is
    // last-write-wins (fine for scalars); array keys use append/removeItems
    // so two terminals marking different scammers both keep theirs.
    //
    // Optimistic: the UI updates at once; if the save fails the change is
    // rolled back and the error rethrown so callers can show it.
    //
    // Callers whose operation is BUILT FROM the current config (updateRole's
    // {...current,...updates}, toggleProductPin's pin-or-unpin decision, ...)
    // pass a BUILDER instead of plain ops: when the config had never loaded,
    // the builder runs against the freshly re-read config, never the factory
    // defaults (APP-2). Plain 'set'/'updateItems' ops arriving while the
    // config was unloaded are refused even after a successful re-read — their
    // payload was already built from defaults by then.
    const configWriteSeqRef = useRef(0);
    const updateConfigOps = async (
        opsOrBuilder: ConfigOps | ((cfg: ConfigState) => ConfigOps | null)
    ) => {
        // APP-2: never write from a config that never loaded — the in-memory
        // state would be factory defaults, and even a scoped op (say roles
        // updateItems) built from them can be wrong. Re-read first; refuse
        // the edit if that also fails.
        const wasUnloaded = !configLoadedRef.current;
        let freshBase: ConfigState = config;
        if (wasUnloaded) {
            const { data: row, error } = await supabase.from('app_config').select('data').eq('id', 1).single();
            if (!error && row?.data && typeof row.data === 'object') {
                const { telegramConfigs: _staleBlobCopy, ...rest } = row.data as Record<string, unknown>;
                void _staleBlobCopy;
                freshBase = { ...config, ...rest } as ConfigState;
                absorbServerConfig(row.data as Record<string, unknown>);
            } else if (error?.code === 'PGRST116') {
                // The database CONFIRMED there is no config row: this really
                // is a fresh store, so the defaults are its config.
                configLoadedRef.current = true;
            } else {
                throw new Error(tNow('ui.store.config.notLoadedReread'));
            }
        }
        let ops: ConfigOps;
        if (typeof opsOrBuilder === 'function') {
            const built = opsOrBuilder(freshBase);
            if (!built || Object.keys(built).length === 0) return;
            ops = built;
        } else {
            ops = opsOrBuilder;
            if (wasUnloaded && Object.values(ops).some(o => o.op === 'set' || o.op === 'updateItems')) {
                // The payload was computed from a screen showing factory
                // defaults; the real settings are on screen NOW, so retrying
                // is safe.
                throw new Error(tNow('ui.store.config.notLoadedRedo'));
            }
        }
        assertValidConfigOps(ops);
        const opKeys = Object.keys(ops);
        const seq = ++configWriteSeqRef.current;
        // Snapshot ONLY the keys this write touches, so a failure rolls back
        // this change without discarding whatever other writes or refreshes
        // landed on OTHER keys in the meantime.
        let snapshotVals: Record<string, { present: boolean; value: unknown }> | null = null;
        setConfig(prev => {
            snapshotVals = Object.fromEntries(opKeys.map(k => {
                const rec = prev as unknown as Record<string, unknown>;
                return [k, { present: k in rec, value: rec[k] }];
            }));
            return applyConfigOpsLocally(prev, ops);
        });
        const rollback = () => {
            // Fall back to the closure config when the optimistic updater
            // never flushed (it is still queued, so the keys must be reset).
            const vals = snapshotVals ?? Object.fromEntries(opKeys.map(k => {
                const rec = freshBase as unknown as Record<string, unknown>;
                return [k, { present: k in rec, value: rec[k] }];
            }));
            setConfig(prev => {
                const next = { ...(prev as unknown as Record<string, unknown>) };
                for (const k of opKeys) {
                    const s = vals[k];
                    if (!s) continue;
                    if (s.present) next[k] = s.value; else delete next[k];
                }
                return next as unknown as ConfigState;
            });
        };
        // A slow response overtaken by a later write must not re-impose its
        // older snapshot over the newer edit's keys: absorb the whole merged
        // config only when this is still the LATEST write; otherwise absorb
        // just this write's own keys.
        const absorbMerged = (server: Record<string, unknown>) => {
            if (seq === configWriteSeqRef.current) {
                absorbServerConfig(server);
                return;
            }
            setConfig(prev => {
                const next = { ...(prev as unknown as Record<string, unknown>) };
                for (const k of opKeys) {
                    if (k in server) next[k] = server[k]; else delete next[k];
                }
                return next as unknown as ConfigState;
            });
            configLoadedRef.current = true;
        };
        try {
            // Preferred path: merge inside the database.
            if (configRpcReadyRef.current !== false) {
                const { data, error } = await rpcWithSession('update_app_config', { p_ops: ops });
                if (!error) {
                    configRpcReadyRef.current = true;
                    if (data && typeof data === 'object' && !Array.isArray(data)) {
                        // Refresh the cache from the merged result, picking up
                        // other terminals' edits along the way.
                        absorbMerged(data as Record<string, unknown>);
                    }
                    return;
                }
                if (!isRpcMissingError(error)) {
                    throw new Error(tNow('ui.store.config.updateFailed', { error: error.message }));
                }
                // add_config_functions.sql not run in this store yet — no
                // refusal (config edits are routine): legacy path below.
                configRpcReadyRef.current = false;
                console.warn('update_app_config is missing: run migrations/add_config_functions.sql in this store\'s Supabase SQL editor so settings merge safely across terminals. Falling back to whole-blob writes until then.');
            }
            // Legacy fallback: read the stored blob, apply the SAME operations
            // to it, write it back. Still scoped to the changed keys — a stale
            // screen no longer reverts other keys; only two same-moment
            // writers can still race (the old behaviour, until the migration
            // is run).
            const { data: row, error: readErr } = await supabase.from('app_config').select('data').eq('id', 1).single();
            let base: Record<string, unknown>;
            if (!readErr && row?.data && typeof row.data === 'object') {
                base = row.data as Record<string, unknown>;
            } else if (readErr?.code === 'PGRST116') {
                base = {}; // genuinely no row yet: a fresh store
            } else {
                // Read failed, but the config on screen IS a real loaded one
                // (guarded above) — keep the edit working from it, exactly
                // like the pre-migration behaviour.
                base = { ...freshBase } as unknown as Record<string, unknown>;
            }
            const merged = applyConfigOpsLocally(base, ops);
            const { error: writeErr } = await supabase.from('app_config').upsert({ id: 1, data: merged });
            if (writeErr) throw new Error(tNow('ui.store.config.updateFailed', { error: writeErr.message }));
            absorbMerged(merged);
        } catch (e) {
            console.error('Failed to update config in Supabase:', e);
            rollback(); // roll back the optimistic update (this write's keys only)
            throw e instanceof Error ? e : new Error(String(e));
        }
    };

    // Prepend a new order id to config.salesOrder WITHOUT clobbering the rest
    // of the config — now just a scoped op; losing the manual row position is
    // never worth failing the order, so errors are only logged.
    const prependToSalesOrder = async (saleId: string) => {
        try {
            await updateConfigOps({ salesOrder: { op: 'prepend', items: [saleId] } });
        } catch (e) {
            console.error('Failed to persist sales order position:', e);
        }
    };

    // The add/remove helpers RETURN updateConfigOps' promise so the UI (e.g.
    // ConfigModal) can await and surface a failed save. Each sends ONLY its
    // own key's operation: appends/removals merge additively in the database,
    // so two terminals editing different lists — or adding different entries
    // to the SAME list — no longer overwrite each other (APP-1). The "already
    // there" early-returns stay as a UI nicety, but the database's identity
    // check is what actually prevents duplicates.
    const addShippingCompany = (name: string) => {
        if ((config.shippingCompanies || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ shippingCompanies: { op: 'append', items: [name] } });
    };

    const removeShippingCompany = (name: string) => {
        // A removed courier is unticked from "Get File books COD" too.
        // codGetFileCompanies needs manage_orders (a refused key fails the
        // whole save), and the checkout form's gear lets create_orders users
        // remove couriers. So a user allowed to edit the ticks always sends
        // the untick (the database applies it to the live list, even if
        // another terminal ticked the courier after this one loaded); anyone
        // else sends it only when this copy shows a tick.
        const ticks = codTicksFor(config.codGetFileCompanies, name);
        const canTick = hasPermission('manage_orders') || hasPermission('manage_settings');
        const untick = Array.from(new Set([name, ...ticks]));
        return updateConfigOps({
            shippingCompanies: { op: 'removeItems', values: [name] },
            ...((canTick || ticks.length) ? { codGetFileCompanies: { op: 'removeItems', values: untick } } : {}),
        });
    };

    // Ticks / unticks a courier for "Get File books the COD receipt".
    const setCodGetFileCompany = (company: string, on: boolean) => {
        return updateConfigOps({
            // Untick every stored spelling the checkbox matched (the box
            // ignores case and spaces; the database removes exact values).
            codGetFileCompanies: on ? { op: 'append', items: [company] }
                : { op: 'removeItems', values: Array.from(new Set([company, ...codTicksFor(config.codGetFileCompanies, company)])) },
        });
    };

    const updateShippingRate = (company: string, rate: number) => {
        return updateShippingRates({ [company]: rate });
    };

    // Save several companies' rates in ONE write, scoped to the shippingRates
    // key (DSH-2). The old per-company loop built every upsert from the same
    // stale closure config, so with N changed rates only the last write to
    // land kept its new value. One merge op through updateConfigOps saves all
    // the changed rates together and touches nothing else in the config.
    const updateShippingRates = (rates: Record<string, number>) => {
        return updateConfigOps({ shippingRates: { op: 'merge', value: { ...rates } } });
    };

    // Tracking page URL per shipping company ({tracking} = waybill number).
    // An empty template removes the override (a recognised carrier such as
    // J&T then falls back to its built-in template).
    const updateTrackingUrlTemplate = (company: string, template: string) => {
        const t = template.trim();
        return updateConfigOps({
            trackingUrlTemplates: t
                ? { op: 'merge', value: { [company]: t } }
                : { op: 'unsetKeys', keys: [company] }
        });
    };

    const addSalesman = (name: string) => {
        if ((config.salesmen || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ salesmen: { op: 'append', items: [name] } });
    };

    const removeSalesman = (name: string) => {
        return updateConfigOps({ salesmen: { op: 'removeItems', values: [name] } });
    };

    const addCategory = (name: string) => {
        if ((config.categories || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ categories: { op: 'append', items: [name] } });
    };

    const removeCategory = (name: string) => {
        return updateConfigOps({ categories: { op: 'removeItems', values: [name] } });
    };

    const addPage = (name: string) => {
        if ((config.pages || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ pages: { op: 'append', items: [name] } });
    };

    const removePage = (name: string) => {
        return updateConfigOps({ pages: { op: 'removeItems', values: [name] } });
    };

    // Districts/communes layered on top of the official src/data/cambodia.json
    // hierarchy (Sales Setup's Provinces browser). A custom entry is ours to
    // delete outright; an official one is only ever hidden via its code going
    // onto the removed list, since the underlying JSON itself is read-only.
    const addCustomDistrict = (provinceCode: string, name: string) => {
        const trimmed = name.trim();
        if (!trimmed) return Promise.resolve();
        const entry = { code: `custom-${generateUUID()}`, provinceCode, khmer: trimmed, latin: trimmed };
        return updateConfigOps({ customDistricts: { op: 'append', items: [entry], idKey: 'code' } });
    };

    const removeDistrictEntry = (code: string, isCustom: boolean) => {
        if (isCustom) {
            return updateConfigOps({ customDistricts: { op: 'removeItems', values: [code], idKey: 'code' } });
        }
        if ((config.removedDistrictCodes || []).includes(code)) return Promise.resolve();
        return updateConfigOps({ removedDistrictCodes: { op: 'append', items: [code] } });
    };

    const addCustomCommune = (districtCode: string, name: string) => {
        const trimmed = name.trim();
        if (!trimmed) return Promise.resolve();
        const entry = { code: `custom-${generateUUID()}`, districtCode, khmer: trimmed, latin: trimmed };
        return updateConfigOps({ customCommunes: { op: 'append', items: [entry], idKey: 'code' } });
    };

    const removeCommuneEntry = (code: string, isCustom: boolean) => {
        if (isCustom) {
            return updateConfigOps({ customCommunes: { op: 'removeItems', values: [code], idKey: 'code' } });
        }
        if ((config.removedCommuneCodes || []).includes(code)) return Promise.resolve();
        return updateConfigOps({ removedCommuneCodes: { op: 'append', items: [code] } });
    };

    // Un-hide an official district/commune: drop its code from the removed
    // list (same scoped removeItems op the other lists use, so a concurrent
    // hide of a different code on another terminal survives).
    const restoreDistrictEntry = (code: string) =>
        updateConfigOps({ removedDistrictCodes: { op: 'removeItems', values: [code] } });
    const restoreCommuneEntry = (code: string) =>
        updateConfigOps({ removedCommuneCodes: { op: 'removeItems', values: [code] } });

    const addCustomerCare = (name: string) => {
        if ((config.customerCare || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ customerCare: { op: 'append', items: [name] } });
    };

    const removeCustomerCare = (name: string) => {
        return updateConfigOps({ customerCare: { op: 'removeItems', values: [name] } });
    };

    // Sales Setup › Rejection Reasons. The first edit of a store that never
    // saved a list saves the whole list, defaults included (rejectionReasonOp).
    const rejectionReasons = useMemo(() => rejectionReasonList(config.rejectionReasons), [config.rejectionReasons]);
    // That whole-list save is built from what is saved NOW: re-read the key
    // when this copy has none, so another editor's first save isn't replaced.
    const editRejectionReasons = async (action: 'add' | 'remove', name: string) => {
        let saved: unknown = config.rejectionReasons;
        if (!Array.isArray(saved)) {
            const { data: row, error } = await supabase.from('app_config').select('data').eq('id', 1).single();
            if (error && error.code !== 'PGRST116') throw error;
            saved = (row?.data as Record<string, unknown> | undefined)?.rejectionReasons;
        }
        const op = rejectionReasonOp(saved, action, name);
        // A builder: built from the row just read, so it is not refused when
        // this copy's config never loaded (a plain 'set' would be).
        if (op) await updateConfigOps(() => ({ rejectionReasons: op }));
    };
    const addRejectionReason = (name: string) => editRejectionReasons('add', name);
    const removeRejectionReason = (name: string) => editRejectionReasons('remove', name);

    // Sales Setup › Discounts. Saved as the whole list (objects), built from
    // the list read fresh, so another editor's change since isn't dropped.
    const discountPresets = useMemo(() => discountPresetList(config.discountPresets), [config.discountPresets]);
    const editDiscountPresets = async (change: (list: DiscountPreset[]) => DiscountPreset[]) => {
        const { data: row, error } = await supabase.from('app_config').select('data').eq('id', 1).single();
        if (error && error.code !== 'PGRST116') throw error;
        const fresh = discountPresetList((row?.data as Record<string, unknown> | undefined)?.discountPresets);
        const next = change(fresh);
        if (JSON.stringify(next) === JSON.stringify(fresh)) {
            // Nothing to write, but show what is saved (an edit made elsewhere).
            setConfig(prev => ({ ...prev, discountPresets: fresh }));
            return;
        }
        // A builder: built from the row just read, so it is not refused when
        // this copy's config never loaded (a plain 'set' would be).
        await updateConfigOps(() => ({ discountPresets: { op: 'set', value: next } }));
    };
    // Sales Setup › Delivery Types. Both keys are written from the row read
    // fresh (builder: works when this copy's config never loaded). Removing a
    // type also takes it off the couriers that had it, in the same write.
    const deliveryTypes = useMemo(() => deliveryTypeList(config.deliveryTypes), [config.deliveryTypes]);
    // Same object until the map's contents change: Orders refetches on it.
    const courierMapKey = JSON.stringify(courierTypeMap(config.courierDeliveryTypes));
    const courierDeliveryTypes = useMemo<Record<string, string>>(() => JSON.parse(courierMapKey), [courierMapKey]);
    const readConfigRow = async (): Promise<Record<string, unknown>> => {
        const { data: row, error } = await supabase.from('app_config').select('data').eq('id', 1).single();
        if (error && error.code !== 'PGRST116') throw error;
        return (row?.data as Record<string, unknown> | undefined) || {};
    };
    const addDeliveryType = async (name: string) => {
        const row = await readConfigRow();
        const op = deliveryTypeOp(row.deliveryTypes, 'add', name);
        if (op) await updateConfigOps(() => ({ deliveryTypes: op }));
        else setConfig(prev => ({ ...prev, deliveryTypes: row.deliveryTypes as string[] | undefined }));
    };
    const removeDeliveryType = async (name: string) => {
        const row = await readConfigRow();
        const op = deliveryTypeOp(row.deliveryTypes, 'remove', name);
        if (!op) { setConfig(prev => ({ ...prev, deliveryTypes: row.deliveryTypes as string[] | undefined })); return; }
        // Only the couriers that had it are unset (a scoped op, not the whole map).
        const free = freeCouriersOfTypeOp(courierTypeMap(row.courierDeliveryTypes), name);
        await updateConfigOps(() => ({ deliveryTypes: op, ...(free ? { courierDeliveryTypes: free } : {}) }));
    };
    const setCourierDeliveryType = async (company: string, type: string) => {
        const row = await readConfigRow();
        const map = courierTypeMap(row.courierDeliveryTypes);
        // Scoped to this courier's keys: another courier's edit landing
        // meanwhile is kept.
        const op = courierTypeOp(map, company, type);
        if (!op) { setConfig(prev => ({ ...prev, courierDeliveryTypes: map })); return; }
        await updateConfigOps(() => ({ courierDeliveryTypes: op }));
    };
    // Sales Setup › Customer Groups, written like Delivery Types: from the row
    // read fresh, each tagging scoped to its phone, and removing a group
    // takes its customers out of it in the same write.
    const customerGroups = useMemo(() => customerGroupList(config.customerGroups), [config.customerGroups]);
    // Same object until the map's contents change: Orders refetches on it.
    const memberMapKey = JSON.stringify(customerGroupMemberMap(config.customerGroupMembers));
    const customerGroupMembers = useMemo<CustomerGroupMembers>(() => JSON.parse(memberMapKey), [memberMapKey]);
    const addCustomerGroup = async (name: string) => {
        const row = await readConfigRow();
        const op = customerGroupOp(row.customerGroups, 'add', name);
        if (op) await updateConfigOps(() => ({ customerGroups: op }));
        else setConfig(prev => ({ ...prev, customerGroups: row.customerGroups as string[] | undefined }));
    };
    const removeCustomerGroup = async (name: string) => {
        const row = await readConfigRow();
        const op = customerGroupOp(row.customerGroups, 'remove', name);
        if (!op) { setConfig(prev => ({ ...prev, customerGroups: row.customerGroups as string[] | undefined })); return; }
        const free = freeMembersOfGroupOp(customerGroupMemberMap(row.customerGroupMembers), name);
        // Off its Price Level too (Sales Setup › Price Levels), in the same write.
        const levels = priceLevelList(row.priceLevels);
        const levelsAfter = withoutGroupOnLevels(levels, name);
        const unlink = JSON.stringify(levelsAfter) !== JSON.stringify(levels);
        await updateConfigOps(() => ({
            customerGroups: op,
            ...(free ? { customerGroupMembers: free } : {}),
            ...(unlink ? { priceLevels: { op: 'set' as const, value: levelsAfter } } : {}),
        }));
    };
    const setCustomerGroup = async (phone: string, group: string, name?: string) => {
        const row = await readConfigRow();
        const map = customerGroupMemberMap(row.customerGroupMembers);
        const op = customerGroupMemberOp(map, phone, group, name);
        if (!op) { setConfig(prev => ({ ...prev, customerGroupMembers: map })); return; }
        await updateConfigOps(() => ({ customerGroupMembers: op }));
    };
    // Sales Setup › Price Levels: a small list saved whole, like Discounts,
    // built from the row read fresh (a builder: not refused when this copy's
    // config never loaded).
    const priceLevelsKey = JSON.stringify(priceLevelList(config.priceLevels));
    const priceLevels = useMemo<PriceLevel[]>(() => JSON.parse(priceLevelsKey), [priceLevelsKey]);
    const editPriceLevels = async (change: (list: PriceLevel[]) => PriceLevel[]) => {
        const row = await readConfigRow();
        const fresh = priceLevelList(row.priceLevels);
        const next = change(fresh);
        if (JSON.stringify(next) === JSON.stringify(fresh)) { setConfig(prev => ({ ...prev, priceLevels: fresh })); return; }
        await updateConfigOps(() => ({ priceLevels: { op: 'set', value: next } }));
    };
    // A name saved meanwhile (another admin) is refused, not silently kept.
    const addPriceLevel = (name: string, pct: number) => editPriceLevels(list => {
        if (list.some(l => l.name.trim().toLowerCase() === name.trim().toLowerCase())) throw new Error(tNow('ui.admin.salesSetup.priceLevel.duplicate'));
        return withPriceLevel(list, name, pct);
    });
    const removePriceLevel = (name: string) => editPriceLevels(list => withoutPriceLevel(list, name));
    const setPriceLevelGroup = (level: string, group: string, on: boolean) => editPriceLevels(list => withLevelGroup(list, level, group, on));

    const addDiscountPreset = async (p: DiscountPreset) => {
        let taken = false;
        await editDiscountPresets(list => {
            taken = list.some(x => x.name.trim().toLowerCase() === p.name.trim().toLowerCase());
            return taken ? list : withDiscountPreset(list, p.name, p.type, p.value);
        });
        // Added elsewhere meanwhile: the list on screen is now the saved one.
        if (taken) throw new Error(tNow('ui.admin.salesSetup.discount.duplicate'));
    };
    const removeDiscountPreset = (name: string) => editDiscountPresets(list => withoutDiscountPreset(list, name));

    const addPaymentMethod = (name: string) => {
        if ((config.paymentMethods || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ paymentMethods: { op: 'append', items: [name] } });
    };

    const removePaymentMethod = (name: string) => {
        // A removed Method is unticked from "COD payment methods" too, on
        // the same terms as removeShippingCompany's codGetFileCompanies
        // untick: that key needs manage_orders (sg_config_key_check), and the
        // checkout form's gear lets create_orders users remove Methods, so
        // the untick goes only when the user may edit ticks or this copy
        // shows the Method ticked — and only when the list was ever saved
        // (an unsaved one is derived from the Methods, nothing to untick).
        const ticks = Array.isArray(config.codPaymentMethods) ? codTicksFor(config.codPaymentMethods, name) : [];
        const canTick = hasPermission('manage_orders') || hasPermission('manage_settings');
        const untick = Array.from(new Set([name, ...ticks]));
        return updateConfigOps({
            paymentMethods: { op: 'removeItems', values: [name] },
            ...((Array.isArray(config.codPaymentMethods) && (canTick || ticks.length)) ? { codPaymentMethods: { op: 'removeItems', values: untick } } : {}),
        });
    };

    // The Pay By methods ticked as COD: the saved list, else a Method named
    // COD (utils/cashBankAccounts defaultCodPaymentMethods — the SQL twin
    // op_cod_method falls back to the same name).
    const codPaymentMethods = Array.isArray(config.codPaymentMethods)
        ? config.codPaymentMethods
        : defaultCodPaymentMethods(config.paymentMethods);

    // Ticks / unticks a Pay By as a COD payment method. The first tick on a
    // store that never saved the list writes the whole derived list, so the
    // implied COD entry is kept (an append on an absent key would drop it).
    const setCodPaymentMethod = (method: string, on: boolean) => {
        if (!Array.isArray(config.codPaymentMethods)) {
            const next = on ? [...codPaymentMethods.filter(m => m !== method), method] : codPaymentMethods.filter(m => m !== method);
            return updateConfigOps({ codPaymentMethods: { op: 'set', value: next } });
        }
        return updateConfigOps({
            // Untick every stored spelling the checkbox matched.
            codPaymentMethods: on ? { op: 'append', items: [method] }
                : { op: 'removeItems', values: Array.from(new Set([method, ...codTicksFor(config.codPaymentMethods, method)])) },
        });
    };

    const addCity = (name: string) => {
        if ((config.cities || []).includes(name)) return Promise.resolve();
        return updateConfigOps({ cities: { op: 'append', items: [name] } });
    };

    const removeCity = (name: string) => {
        return updateConfigOps({ cities: { op: 'removeItems', values: [name] } });
    };

    // All blocklist matching is by normalized (digits-only) phone — entries and
    // order snapshots carry mixed formats, and exact-string comparison let
    // blocked customers slip through. The database applies the same rule
    // (norm: 'phone'), so two terminals marking DIFFERENT scammers at the same
    // moment both land on the list, and marking the same one twice doesn't
    // duplicate it (APP-1's scenario).
    const addBlockedCustomer = async (customer: BlockedCustomer) => {
        const existing = config.blockedCustomers || [];
        if (existing.some(c => normalizePhone(c.phone) === normalizePhone(customer.phone))) return; // already blocked
        try {
            await updateConfigOps({ blockedCustomers: { op: 'append', items: [customer], idKey: 'phone', norm: 'phone' } });
        } catch (error: any) {
            alert(tNow('ui.store.blocked.markFailed', { error: error.message }));
        }
    };

    const addBlockedCustomers = async (customers: BlockedCustomer[]) => {
        const existing = config.blockedCustomers || [];
        const seen = new Set(existing.map(e => normalizePhone(e.phone)));
        const newCustomers: BlockedCustomer[] = [];
        for (const c of customers) {
            const key = normalizePhone(c.phone);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            newCustomers.push(c);
        }
        if (newCustomers.length === 0) return;
        try {
            await updateConfigOps({ blockedCustomers: { op: 'append', items: newCustomers, idKey: 'phone', norm: 'phone' } });
        } catch (error: any) {
            alert(tNow('ui.store.blocked.markManyFailed', { error: error.message }));
        }
    };

    const removeBlockedCustomer = (phone: string) => {
        updateConfigOps({ blockedCustomers: { op: 'removeItems', values: [phone], idKey: 'phone', norm: 'phone' } })
            .catch((error: Error) => alert(tNow('ui.store.blocked.unblockFailed', { error: error.message })));
    };

    // Batched unblock in ONE config write.
    const removeBlockedCustomers = (phones: string[]) => {
        updateConfigOps({ blockedCustomers: { op: 'removeItems', values: phones, idKey: 'phone', norm: 'phone' } })
            .catch((error: Error) => alert(tNow('ui.store.blocked.unblockManyFailed', { error: error.message })));
    };

    // The phone is the entry's identity: updates may change name/reason/etc.,
    // never the phone itself (block the new number instead). Built via a
    // BUILDER so the entry is resolved from the re-read config, never from
    // factory defaults (APP-2).
    const updateBlockedCustomer = (phone: string, updates: Partial<BlockedCustomer>) => {
        const key = normalizePhone(phone);
        updateConfigOps(cfg => {
            const entry = (cfg.blockedCustomers || []).find(c => normalizePhone(c.phone) === key);
            if (!entry) return null;
            return { blockedCustomers: { op: 'updateItems', items: [{ ...entry, ...updates, phone: entry.phone }], idKey: 'phone', norm: 'phone' } };
        }).catch((error: Error) => alert(tNow('ui.store.blocked.updateFailed', { error: error.message })));
    };

    // Builder: whether this click pins or UNpins is decided against the
    // re-read config when the boot load had failed, not the defaults.
    const toggleProductPin = (productId: string) => {
        updateConfigOps(cfg => {
            const pinned = cfg.pinnedProducts || [];
            return pinned.includes(productId)
                ? { pinnedProducts: { op: 'removeItems', values: [productId] } }
                : { pinnedProducts: { op: 'append', items: [productId] } };
        }).catch((error: Error) => alert(tNow('ui.store.product.pinFailed', { error: error.message })));
    };

    // Load pinned columns from localStorage on user change
    useEffect(() => {
        if (currentUser) {
            const key = `pinnedOrderColumns_${currentUser.id || currentUser.name}`;
            const stored = localStorage.getItem(key);
            setPinnedOrderColumns(stored ? JSON.parse(stored) : []);
        } else {
            setPinnedOrderColumns([]);
        }
    }, [currentUser]);

    const toggleOrderColumnPin = (columnId: string) => {
        setPinnedOrderColumns(prev => {
            const updated = prev.includes(columnId)
                ? prev.filter(id => id !== columnId)
                : [...prev, columnId];
            if (currentUser) {
                const key = `pinnedOrderColumns_${currentUser.id || currentUser.name}`;
                localStorage.setItem(key, JSON.stringify(updated));
            }
            return updated;
        });
    };

    // A drag reorder is a whole-array statement by nature: 'set' (last write
    // wins for simultaneous drags, which is the only sane outcome) — but it
    // no longer touches any OTHER key, so an Inventory drag can't wipe the
    // blocklist or roles any more.
    const updateProductOrder = (order: string[]) => {
        updateConfigOps({ productOrder: { op: 'set', value: order } })
            .catch((error: Error) => alert(tNow('ui.store.product.orderFailed', { error: error.message })));
    };

    const [cart, setCart] = useState<CartItem[]>([]);
    const [editingOrder, setEditingOrder] = useState<Sale | null>(null);

    // Persistence - REMOVED (Migrated to Supabase)
    // LocalStorage syncing caused QuotaExceededError and is no longer needed.


    // Cart Actions
    const addToCart = (product: Product) => {
        setCart(prev => {
            const existing = prev.find(item => item.id === product.id);
            if (existing) {
                // Check stock limit
                if (existing.quantity >= product.stock) return prev;
                return prev.map(item =>
                    item.id === product.id ? { ...item, quantity: item.quantity + 1 } : item
                );
            }
            return [...prev, { ...product, quantity: 1 }];
        });
    };

    const removeFromCart = (productId: string) => {
        setCart(prev => prev.filter(item => item.id !== productId));
    };

    const updateCartQuantity = (productId: string, quantity: number) => {
        if (quantity <= 0) {
            removeFromCart(productId);
            return;
        }

        const product = products.find(p => p.id === productId);
        if (!product || quantity > product.stock) return;

        setCart(prev => prev.map(item =>
            item.id === productId ? { ...item, quantity } : item
        ));
    };

    const clearCart = () => setCart([]);
    const updateCart = (items: CartItem[]) => setCart(items);

    // Customer Actions
    const addCustomer = async (customerData: Omit<Customer, 'id'>) => {
        const newCustomer: Customer = {
            ...customerData,
            id: Date.now().toString()
        };
        setCustomers(prev => [...prev, newCustomer]);
        await supabase.from('customers').insert(newCustomer);
    };

    const updateCustomer = async (id: string, updates: Partial<Customer>) => {
        setCustomers(prev => prev.map(c => c.id === id ? { ...c, ...updates } : c));
        await supabase.from('customers').update(updates).eq('id', id);
    };

    const deleteCustomer = async (id: string) => {
        setCustomers(prev => prev.filter(c => c.id !== id));
        await supabase.from('customers').delete().eq('id', id);
    };

    // Transaction Actions
    const addTransaction = async (transaction: Omit<Transaction, 'id' | 'created_at'>) => {
        try {
            const newTransaction = {
                ...transaction,
                id: generateUUID()
            };
            // A riel row carries currency / original_amount / exchange_rate;
            // a store that has not run add_khr_currency.sql lacks those
            // columns, so they are dropped and the insert retried.
            let { data, error } = await supabase.from('transactions').insert([newTransaction]).select().single();
            if (error && isMissingCurrencyColumnError(error)) {
                ({ data, error } = await supabase.from('transactions').insert([stripCurrency(newTransaction)]).select().single());
            }
            if (error) throw error;
            if (data) setTransactions(prev => [data, ...prev]);
        } catch (error) {
            console.error('Error adding transaction:', error);
            throw error;
        }
    };

    const updateTransaction = async (id: string, updates: Partial<Transaction>) => {
        try {
            let { data, error } = await supabase.from('transactions').update(updates).eq('id', id).select().single();
            if (error && isMissingCurrencyColumnError(error)) {
                ({ data, error } = await supabase.from('transactions').update(stripCurrency(updates)).eq('id', id).select().single());
            }
            if (error) throw error;
            if (data) setTransactions(prev => prev.map(t => t.id === id ? data : t));
        } catch (error) {
            console.error('Error updating transaction:', error);
            throw error;
        }
    };

    const deleteTransaction = async (id: string) => {
        try {
            const { error } = await supabase.from('transactions').delete().eq('id', id);
            if (error) throw error;
            setTransactions(prev => prev.filter(t => t.id !== id));
        } catch (error) {
            console.error('Error deleting transaction:', error);
            throw error;
        }
    };

    const deleteTransactions = async (ids: string[]) => {
        try {
            const { error } = await supabase.from('transactions').delete().in('id', ids);
            if (error) throw error;
            setTransactions(prev => prev.filter(t => !ids.includes(t.id)));
        } catch (error) {
            console.error('Error deleting transactions:', error);
            throw error;
        }
    };

    // Sales Actions
    const processSale = async (paymentMethod: Sale['paymentMethod'], discount: number = 0, customer?: Sale['customer']): Promise<Sale | undefined> => {
        if (cart.length === 0) return;

        const subtotal = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
        const total = Math.max(0, subtotal - discount);

        const newSale: Sale = {
            id: generateUUID(),
            items: [...cart],
            total,
            discount,
            date: new Date().toISOString(),
            paymentMethod,
            type: 'POS',
            customer: customer || {
                name: 'General Customer',
                phone: '',
            },
            amountReceived: paymentMethod === 'COD' ? 0 : total, // Initial logic for receipt
            paymentStatus: paymentMethod === 'COD' ? 'Unpaid' : 'Paid', // Assuming instant pay if not COD
            salesman: 'Sokheng', // Default or fetch from auth
            customerCare: 'Chantha'
        };

        // If paying instantly (not COD), record the income transaction
        if (newSale.paymentStatus === 'Paid') {
            const transactionId = generateUUID();
            const newTransaction = {
                id: transactionId,
                date: new Date().toISOString(),
                type: 'Income' as const,
                category: 'លក់រាយ',
                amount: newSale.amountReceived || newSale.total,
                description: newSale.customer?.name || 'Customer',
                addedBy: currentUser?.name || 'System',
                order_id: newSale.id,
                customer_phone: newSale.customer?.phone || null
            };

            // Optimistic update
            setTransactions(prev => [newTransaction, ...prev]);

            // Async insert — order_id/customer_phone need migrations/add_transaction_order_link.sql.
            // Strip only the column(s) an older instance's error actually names and retry, so one
            // missing column never also drops another, still-valid one.
            const insertPayload: Record<string, unknown> = {
                id: newTransaction.id,
                date: newTransaction.date,
                type: newTransaction.type,
                category: newTransaction.category,
                amount: newTransaction.amount,
                description: newTransaction.description,
                added_by: newTransaction.addedBy,
                order_id: newTransaction.order_id,
                customer_phone: newTransaction.customer_phone
            };
            (async () => {
                let error: { message?: string } | null | undefined;
                for (let attempt = 0; attempt < 3; attempt++) {
                    ({ error } = await supabase.from('transactions').insert([insertPayload]));
                    if (!error) break;
                    const msg = error.message || '';
                    let stripped = false;
                    if (/order_id/i.test(msg) && 'order_id' in insertPayload) { delete insertPayload.order_id; stripped = true; }
                    if (/customer_phone/i.test(msg) && 'customer_phone' in insertPayload) { delete insertPayload.customer_phone; stripped = true; }
                    if (!stripped) break;
                }
                if (error) console.error('Failed to create transaction for POS sale:', error);
            })();
        }

        // Update Sales Local
        setSales(prev => [newSale, ...prev]);

        // Clear Cart Local
        clearCart();

        // Async Updates
        // 1. Insert Sale
        const { error: saleError } = await supabase.from('sales').insert({
            id: newSale.id,
            total,
            discount,
            date: newSale.date,
            payment_method: paymentMethod,
            type: 'POS',
            salesman: newSale.salesman,
            customer_care: newSale.customerCare,
            amount_received: newSale.amountReceived,
            payment_status: newSale.paymentStatus,
            customer_snapshot: newSale.customer,
            order_status: 'Closed', // POS sales usually closed? Or Open?
            page_source: newSale.customer?.page || null
        });

        if (saleError) console.error('Sale insert error', saleError);

        // 2. Insert Items
        const itemsPayload = newSale.items.map(item => ({
            id: generateUUID(),
            sale_id: newSale.id,
            product_id: item.id,
            name: item.name,
            price: item.price,
            quantity: item.quantity
            // image: item.image - Removed to save DB space
        }));
        const { error: itemsError } = await supabase.from('sale_items').insert(itemsPayload);
        if (itemsError) {
            console.error('Failed to insert items:', itemsError);
            throw new Error(tNow('ui.store.order.insertItemsFailed', { error: itemsError.message }));
        }

        // 3. Update Stock - REMOVED (As requested by user, skip POS auto deduct)
        /*
        newSale.items.forEach(async (item) => {
            // Local update
            setProducts(prev => prev.map(p => {
                if (p.id === item.id) return { ...p, stock: p.stock - item.quantity };
                return p;
            }));
            // DB update
            const { data: current } = await supabase.from('products').select('stock').eq('id', item.id).single();
            if (current) {
                await supabase.from('products').update({ stock: current.stock - item.quantity }).eq('id', item.id);
            }
        });
        */

        // Update salesOrder config (scoped write — see prependToSalesOrder)
        prependToSalesOrder(newSale.id);

        return newSale;
    };

    // Inventory Actions
    // Returns the created product (or null on failure), so callers like the
    // PO form's inline "create product" can select it right away.
    const addProduct = async (productData: Omit<Product, 'id'>): Promise<Product | null> => {
        const openingStock = Number(productData.stock) || 0;
        // The product row starts at stock 0; opening stock goes in through
        // add_product_stock below, which writes the layers, the restock row
        // and the movement with it.
        const newProduct: Product = {
            ...productData,
            stock: 0,
            id: Date.now().toString(),
            createdAt: new Date().toISOString()
        };
        // Optimistic update
        setProducts(prev => [...prev, newProduct]);

        // Map to DB structure
        const dbProduct = {
            id: newProduct.id,
            name: newProduct.name,
            price: newProduct.price,
            purchase_cost: newProduct.purchaseCost || 0,
            stock: 0,
            low_stock_threshold: newProduct.lowStockThreshold,
            image: newProduct.image,
            category: newProduct.category,
            model: newProduct.model,
            sku: newProduct.sku,
            invoice_number: newProduct.invoiceNumber,
            supplier: newProduct.supplier
        };

        const { error } = await supabase.from('products').insert(dbProduct);
        if (error) {
            console.error('Error adding product:', error);
            alert(tNow('ui.store.product.addFailed', { error: error.message }));
            // Rollback local state
            setProducts(prev => prev.filter(p => p.id !== newProduct.id));
            return null;
        }
        if (openingStock > 0) {
            try {
                await addStock(newProduct.id, openingStock, newProduct.purchaseCost || 0, 'Opening stock');
                newProduct.stock = openingStock;
            } catch (e) {
                alert(tNow('ui.store.product.openingStockFailed', { name: newProduct.name, qty: openingStock, error: e instanceof Error ? e.message : String(e) }));
            }
        }
        setProductsUpdatedAt(Date.now());
        dispatchActivity({ action: 'product_added', description: `Product "${newProduct.name}" added`, userId: currentUser?.id, userName: currentUser?.name, metadata: { productId: newProduct.id } });
        return newProduct;
    };

    // Never writes stock: a stock change goes through adjustStock (a posted
    // stock adjustment), which keeps the FIFO layers and the ledger with it.
    const updateProduct = async (id: string, productUpdates: Partial<Product>) => {
        const { stock: ignoredStock, ...updates } = productUpdates;
        if (ignoredStock !== undefined) {
            console.warn('updateProduct ignores stock; use adjustStock.');
        }
        setProducts(prev => prev.map(p => p.id === id ? { ...p, ...updates } : p));

        // Map updates to DB structure
        const dbUpdates: any = {};
        if (updates.name !== undefined) dbUpdates.name = updates.name;
        if (updates.price !== undefined) dbUpdates.price = updates.price;
        if (updates.purchaseCost !== undefined) dbUpdates.purchase_cost = updates.purchaseCost;
        if (updates.lowStockThreshold !== undefined) dbUpdates.low_stock_threshold = updates.lowStockThreshold;
        if (updates.image !== undefined) dbUpdates.image = updates.image;
        if (updates.category !== undefined) dbUpdates.category = updates.category;
        if (updates.model !== undefined) dbUpdates.model = updates.model;
        if (updates.sku !== undefined) dbUpdates.sku = updates.sku;
        if (updates.invoiceNumber !== undefined) dbUpdates.invoice_number = updates.invoiceNumber;
        if (updates.supplier !== undefined) dbUpdates.supplier = updates.supplier;

        await supabase.from('products').update(dbUpdates).eq('id', id);
        setProductsUpdatedAt(Date.now());
    };

    const deleteProduct = async (id: string) => {
        // Soft delete the product to preserve foreign key constraints in sale_items
        const { error } = await supabase.from('products').update({ is_active: false }).eq('id', id);
        if (error) {
            console.error('Error soft-deleting product:', error);
            alert(tNow('ui.store.product.deleteFailed', { error: error.message }));
            // Re-fetch to sync state?
            const { data } = await supabase.from('products').select('*').eq('id', id).single();
            if (data) setProducts(prev => [...prev, data]);
        } else {
            setProducts(prev => prev.filter(p => p.id !== id));
            setProductsUpdatedAt(Date.now());
            dispatchActivity({ action: 'product_deleted', description: `Product deleted`, userId: currentUser?.id, userName: currentUser?.name, metadata: { productId: id } });
        }
    };

    const deleteProducts = async (ids: string[]) => {
        // Soft delete the products to preserve foreign key constraints
        const { error } = await supabase.from('products').update({ is_active: false }).in('id', ids);
        if (error) {
            console.error('Error soft-deleting products:', error);
            alert(tNow('ui.store.product.deleteManyFailed', { error: error.message }));
        } else {
            setProducts(prev => prev.filter(p => !ids.includes(p.id)));
            setProductsUpdatedAt(Date.now());
        }
    };

    // Inactive = not sold any more, NOT deleted (that is is_active above):
    // the product stays in Inventory, reports and past orders, and only drops
    // out of the pickers that start a new sale. Throws a readable Error.
    const setProductsInactive = async (ids: string[], inactive: boolean) => {
        if (ids.length === 0) return;
        const { error } = await supabase.from('products').update({ inactive }).in('id', ids);
        if (error) {
            console.error('Error changing product inactive flag:', error);
            throw new Error(isMissingColumnError(error, 'inactive')
                ? tNow('ui.store.product.inactiveNeedsMigration')
                : tNow('ui.store.product.inactiveFailed', { error: error.message }));
        }
        const idSet = new Set(ids);
        setProducts(prev => prev.map(p => idSet.has(p.id) ? { ...p, inactive } : p));
        setProductsUpdatedAt(Date.now());
        dispatchActivity({
            action: inactive ? 'product_deactivated' : 'product_reactivated',
            description: `${ids.length} product(s) marked ${inactive ? 'inactive' : 'active'}`,
            userId: currentUser?.id, userName: currentUser?.name, metadata: { productIds: ids },
        });
    };

    // `supplier` feeds the "Supplier / Customer" column in Stock Movements. Without it
    // every stock-in row rendered as "-", since that column falls back to customer_name
    // which is only set for sales-side movements.
    // NOTE: like adjustStock below, this deliberately does NOT toggle the
    // global isLoading — App swaps the whole page for a full-screen loader on
    // that flag, so the PO-receive loop (one addStock per line item) was
    // remounting the page once per item: the screen "loaded" repeatedly and
    // the freshly mounted list fetched BEFORE the status update landed,
    // leaving the Receive button visible. Callers show their own feedback.
    const addStock = async (productId: string, quantity: number, cost?: number, note?: string, supplier?: string) => {
        // The restock's id is picked here and kept when the call fails: if the
        // network dropped after the database added the stock, the retry (same
        // product, quantity and cost) sends the same id and the database adds
        // nothing a second time.
        const signature = JSON.stringify([productId, quantity, cost || 0, note || '', supplier || '']);
        const [restockId] = addStockKeys.take(signature);
        try {
            // One database function (add_product_stock) writes the inventory_items
            // (one per unit, at this cost or the product's purchase cost),
            // products.stock, the restocks row and the stock movement in one
            // transaction: a failure adds nothing.
            const newStock = await callDbFunction<number>('add_product_stock', {
                p_product_id: productId,
                p_quantity: quantity,
                p_cost: cost || 0,
                p_note: note || '',
                p_supplier: supplier || '',
                p_added_by: currentUser?.name || 'Unknown',
                p_created_by: currentUser?.id || null,
                p_today: getLocalYYYYMMDD(),
                p_restock_id: restockId,
            }, tNow('ui.store.area.addingStock'));
            addStockKeys.release(signature);

            // Update local state (functional form — loops must compose)
            setProducts(prev => prev.map(p => p.id === productId ? { ...p, stock: Number(newStock) || 0 } : p));
            setProductsUpdatedAt(Date.now());
        } catch (error: any) {
            // Rethrow so callers can react.
            console.error("Error adding stock:", error);
            throw error;
        }
    };

    // Receives a purchase order into stock — the ONE receive used by the PO
    // list, Receiving and the PO form. One database function
    // (receive_purchase_order) adds what hasn't arrived yet for this PO (from
    // the restocks carrying its 'Received from PO-xxxxxxxx' note), marks it
    // Received and books its Draft purchase entry (Dr Inventory / Cr Accounts
    // Payable, GRN), all in one transaction: a failure changes nothing, and a
    // second click or retry of a received PO is refused. Returns notices worth
    // showing (e.g. a Posted purchase entry it left alone).
    // reopenCancelled: the PO form saving a cancelled order as Received
    // receives it (the list and Receiving never offer a cancelled PO).
    // warehouseId: the database adds received goods to products.stock only
    // ("Unassigned" — no warehouse row), which later blocks any
    // warehouse-checked removal (returns, adjustments) even though the stock
    // exists. With a warehouse chosen (Goods Receipts' picker, or the
    // callers' default warehouse), the just-arrived units are placed there
    // through transfer_warehouse_stock — the same audited move as
    // Warehouses › Move Stock. Placement failing never fails the receive:
    // it comes back as a notice and Move Stock can finish the job.
    const receivePurchaseOrder = async (poId: string, opts?: { reopenCancelled?: boolean; warehouseId?: string }): Promise<string[]> => {
        // What is still missing BEFORE the receive is exactly what it will
        // add now (the database counts the same way, from this PO's restocks).
        let toPlace: { product_id: string; quantity: number }[] = [];
        if (opts?.warehouseId) {
            try {
                const { data: poLines } = await supabase.from('purchase_order_items')
                    .select('product_id, quantity, unit_price').eq('purchase_order_id', poId);
                toPlace = (await outstandingReceipt(poId, poLines || []))
                    .filter(l => l.missing > 0)
                    .map(l => ({ product_id: l.productId, quantity: Math.ceil(l.missing) }));
            } catch { toPlace = []; /* placement is best-effort, the receive is not */ }
        }
        const result = await callDbFunction<{ stock?: Record<string, number> }>('receive_purchase_order', {
            p_po_id: poId,
            p_added_by: currentUser?.name || 'Unknown',
            p_created_by: currentUser?.id || null,
            p_today: getLocalYYYYMMDD(),
            p_reopen_cancelled: !!opts?.reopenCancelled,
        }, tNow('ui.store.area.receivingPurchaseOrders'));
        const stock = result?.stock || {};
        if (Object.keys(stock).length > 0) {
            setProducts(prev => prev.map(p => p.id in stock ? { ...p, stock: Number(stock[p.id]) || 0 } : p));
            setProductsUpdatedAt(Date.now());
        }
        const notices = noticesOf(result);
        if (opts?.warehouseId && toPlace.length > 0) {
            try {
                // The same audited move as Warehouses › Move Stock (it also
                // re-reads warehouse_stock so every screen sees the placement).
                await transferWarehouseStock({
                    fromWarehouseId: null,
                    toWarehouseId: opts.warehouseId,
                    lines: toPlace.map(l => ({ productId: l.product_id, quantity: l.quantity })),
                    date: getLocalYYYYMMDD(),
                    note: poReceiveMarker(poId),
                });
            } catch (e) {
                notices.push(tNow('ui.store.procurement.receiveWarehouseFailed', { error: e instanceof Error ? e.message : String(e) }));
            }
        }
        return notices;
    };

    // NOTE: deliberately does NOT toggle the global isLoading — App renders a
    // full-screen loader on that flag, and this runs from inline cell edits and
    // bulk loops where blanking the app (and losing page state) is wrong.
    // One database function (set_product_stock) locks the product and posts a
    // one-line stock adjustment, so stock, FIFO layers, the movement and the
    // ADJ ledger entry change together. A store without it is refused: a raw
    // stock write would leave the layers behind. Throws; callers report it.
    const adjustStock = async (productId: string, newStock: number, note: string, reason: StockCountReason = 'Count correction') => {
        const { data, error } = await rpcWithSession('set_product_stock', {
            p_product: productId,
            p_new_stock: newStock,
            p_reason: reason,
            p_by: currentUser?.id || null,
            p_note: note || null,
            p_today: getLocalYYYYMMDD(),
        });
        if (error) {
            console.error('Error adjusting stock:', error);
            if (isRpcMissingError(error) || (/set_product_stock|sa_post_adjustment/i.test(error.message || '') && /schema cache|does not exist/i.test(error.message || ''))) {
                throw new Error(SET_STOCK_MISSING_MESSAGE());
            }
            throw new Error(error.message || tNow('ui.store.unknownError'));
        }
        const res = (data || {}) as { stock?: number; ledger?: string };
        const stock = Number(res.stock);
        if (Number.isFinite(stock)) {
            setProducts(prev => prev.map(p => p.id === productId ? { ...p, stock } : p));
        }
        setProductsUpdatedAt(Date.now());
        if (res.ledger === 'no_accounts') {
            console.warn('Stock adjusted, but no Inventory or Cost of Goods Sold account exists — no ledger entry was posted.');
        }
    };

    // Creates an online/retail order: the sales row, its items and — for an
    // order born Paid/Settled or with a Deposit — the income row(s), all in
    // ONE database transaction (create_retail_order). A failure creates
    // nothing: no orphan income, no half order. The order keeps its
    // client-generated id; a retry after a lost reply re-sends the same id
    // and is reported as already created instead of creating a second order.
    const addOnlineOrder = async (order: Omit<Sale, 'id'>, opts?: { money?: MoneyMeta }): Promise<Sale> => {
        const signature = JSON.stringify({
            total: order.total,
            status: order.paymentStatus || '',
            customer: order.customer?.name || '',
            phone: order.customer?.phone || '',
            items: (order.items || []).map(i => [i.id, i.quantity, i.price]),
        });
        const nowMs = Date.now();
        for (const [k, v] of pendingOrderIds) if (nowMs - v.at > ORDER_RETRY_WINDOW_MS) pendingOrderIds.delete(k);
        const held = pendingOrderIds.get(signature);
        const newSale: Sale = {
            ...order,
            id: held ? held.id : nowMs.toString(),
            date: order.date || new Date().toISOString()
        };
        pendingOrderIds.set(signature, { id: newSale.id, at: nowMs });
        // Get File for a ticked courier, and Collected always, book the COD
        // receipt: the order is created Unpaid, then moved there by
        // set_order_payment (create_retail_order books neither).
        const bookGetFileAfter = newSale.paymentStatus === 'Collected'
            || (newSale.paymentStatus === 'Get File' && getFileBooksCod(config.codGetFileCompanies, newSale.shipping?.company));
        // Safety net (the order form already does this): a Salesman's order is
        // created with nothing booked; a deposit/payment rides as a claim.
        if (currentUser?.roleId === 'salesman' && !newSale.paymentClaim
            && (BOOKING_STATUSES.includes(newSale.paymentStatus || '') || (newSale.depositAmount || 0) > 0)
            && await paymentClaimsReady()) {
            const amount = Math.round(((newSale.paymentStatus === 'Deposit' ? newSale.depositAmount : newSale.amountReceived) || newSale.depositAmount || newSale.amountReceived || 0) * 100) / 100;
            if (amount > 0) {
                newSale.paymentClaim = {
                    status: newSale.total > 0 && amount >= newSale.total ? 'Paid' : 'Deposit',
                    amount,
                    ...((newSale.paymentMethod || newSale.depositMethod) ? { method: String(newSale.paymentMethod || newSale.depositMethod) } : {}),
                    date: new Date().toLocaleDateString('en-CA'),
                    by: currentUser?.name || 'Salesman',
                    at: new Date().toISOString(),
                    ...(opts?.money?.currency === 'KHR' ? { currency: 'KHR' as const, original_amount: opts.money.original_amount, exchange_rate: opts.money.exchange_rate } : {}),
                };
            }
            if (opts) opts = { ...opts, money: undefined };
            newSale.paymentStatus = 'Unpaid';
            newSale.amountReceived = 0;
            newSale.depositAmount = 0;
            newSale.depositDate = undefined;
            newSale.depositMethod = undefined;
            newSale.settleDate = undefined;
        }
        const [txId, depTxId] = paymentTxKeys.take('create:' + newSale.id, 2);

        const { data, error } = await rpcWithSession('create_retail_order', {
            p_order: {
                id: newSale.id,
                total: newSale.total,
                discount: newSale.discount,
                date: newSale.date,
                payment_method: newSale.paymentMethod,
                salesman: newSale.salesman,
                customer_care: newSale.customerCare,
                amount_received: newSale.amountReceived,
                // Born Get File for a courier ticked in Sales Setup: created
                // Unpaid, then moved to Get File below through updateOrder,
                // which books the COD receipt (and moves shipping) exactly as
                // the badge does.
                payment_status: bookGetFileAfter ? 'Unpaid' : newSale.paymentStatus,
                deposit_amount: newSale.depositAmount || 0,
                deposit_date: newSale.depositDate || null,
                deposit_method: newSale.depositMethod || null,
                customer_snapshot: newSale.customer,
                page_source: newSale.customer?.page || null,
                shipping_company: newSale.shipping?.company,
                tracking_number: newSale.shipping?.trackingNumber,
                shipping_status: newSale.shipping?.status,
                remark: newSale.remark,
                settle_date: newSale.settleDate || null,
                // The courier collects this order's money (Checkout's "COD"
                // box); older packs ignore the key.
                ...(newSale.codCollected !== undefined ? { cod_collected: newSale.codCollected === true } : {}),
            },
            p_items: newSale.items.map(item => ({ id: item.id, name: item.name, price: item.price, quantity: item.quantity })),
            p_fields: { added_by: currentUser?.name || 'System', tx_id: txId, dep_tx_id: depTxId },
        });
        if (error) {
            // A genuinely different order colliding on the same millisecond id:
            // let the next try mint a fresh id instead of re-sending this one.
            if (/already exists|duplicate key/i.test(error.message || '')) pendingOrderIds.delete(signature);
            console.error('Error creating online order:', error);
            throw new Error(tNow('ui.store.order.createFailed', { error: orderPaymentRpcMessage(error) }));
        }
        pendingOrderIds.delete(signature);
        paymentTxKeys.release('create:' + newSale.id);
        // A Salesman's deposit/payment: the order was created Unpaid (nothing
        // booked); what they entered waits on the order for confirmation.
        if (newSale.paymentClaim) {
            const { error: claimErr } = await supabase.from('sales').update({ payment_claim: newSale.paymentClaim }).eq('id', newSale.id);
            if (claimErr) {
                console.error('Order created, but the unconfirmed payment could not be saved:', claimErr);
                alert(newSale.paymentClaim.status === 'Paid'
                    ? tNow('ui.store.order.claimPaymentNotAttached', { amount: newSale.paymentClaim.amount.toFixed(2) })
                    : tNow('ui.store.order.claimDepositNotAttached', { amount: newSale.paymentClaim.amount.toFixed(2) }));
                newSale.paymentClaim = undefined;
            }
        }

        // A selling price typed in riel (Checkout's តម្លៃលក់): the order's riel
        // amount, for the receipt. create_retail_order doesn't take it, so it
        // is written next; a store without the column keeps the order without
        // it (the receipt then works the riel out from the total).
        if (newSale.customKhrAmount != null) {
            const { error: khrErr } = await supabase.from('sales').update({ custom_khr_amount: newSale.customKhrAmount }).eq('id', newSale.id);
            if (khrErr) {
                console.error('Order created, but its riel amount could not be saved:', khrErr);
                newSale.customKhrAmount = undefined;
            }
        }

        const res = (data || {}) as { already_created?: boolean; transactions?: Transaction[] };
        let resTxs = res.transactions || [];
        // Riel received at checkout: tag the income row the function wrote
        // (no journal entry exists yet at creation).
        if (opts?.money?.currency === 'KHR') {
            const ids = resTxs.length ? resTxs.map(t => t.id) : [txId, depTxId].filter(Boolean) as string[];
            if (await tagRows('transactions', { ids }, opts.money) === 'tagged') {
                resTxs = resTxs.map(t => ({ ...t, ...opts.money }));
            }
        }
        if (resTxs.length > 0) {
            const ids = resTxs.map(t => t.id);
            setTransactions(prev => [...resTxs, ...prev.filter(t => !ids.includes(t.id))]);
        }
        if (bookGetFileAfter && !res.already_created) {
            // Cached as created (Unpaid) first, so updateOrder finds it.
            const created: Sale = { ...newSale, paymentStatus: 'Unpaid', amountReceived: 0, settleDate: undefined };
            setSales(prev => [created, ...prev.filter(sale => sale.id !== newSale.id)]);
            const ok = await updateOrder(newSale.id, {
                paymentStatus: newSale.paymentStatus, amountReceived: newSale.depositAmount || 0, settleDate: null as unknown as string,
                expectedPaymentStatus: 'Unpaid',
            } as Partial<Sale>);
            if (!ok) newSale.paymentStatus = 'Unpaid';
        } else {
            setSales(prev => [newSale, ...prev.filter(sale => sale.id !== newSale.id)]);
        }

        // Update salesOrder config (scoped write — see prependToSalesOrder)
        if (!res.already_created) {
            prependToSalesOrder(newSale.id);
            dispatchActivity({ action: 'order_created', description: `New order #${newSale.id.slice(0, 8)} created — $${newSale.total}`, userId: currentUser?.id, userName: currentUser?.name, metadata: { orderId: newSale.id, total: newSale.total } });
        }
        setSalesUpdatedAt(Date.now());
        return newSale;
    };

    // The status-change, restock and item-edit functions arrive with
    // migrations/add_order_status_function.sql; until it is run, PostgREST
    // reports them as missing. Plain messages for the other failures too.
    const orderRpcMessage = (error: unknown): string => {
        const e = error as { code?: string; message?: string } | null;
        const message = String(e?.message || error || '');
        if (isRpcMissingError(e) || (/set_order_shipping_status|restock_returned_orders|edit_order_items/i.test(message) && /schema cache|does not exist/i.test(message))) {
            return ORDER_FUNCTIONS_MISSING_MESSAGE();
        }
        if (/sale_items_product_id_fkey/i.test(message)) {
            return tNow('ui.store.order.productGone');
        }
        return message || tNow('ui.store.unknownError');
    };

    // Same, for the order-payment functions, which arrive with
    // migrations/add_order_payment_functions.sql.
    const orderPaymentRpcMessage = (error: unknown): string => {
        const e = error as { code?: string; message?: string } | null;
        const message = String(e?.message || error || '');
        if (isRpcMissingError(e) || (/create_retail_order|set_order_payment|delete_retail_orders|apply_restock_payment_side|order_payment_functions_ready/i.test(message) && /schema cache|does not exist/i.test(message))) {
            return ORDER_PAYMENT_FUNCTIONS_MISSING_MESSAGE();
        }
        if (/sale_items_product_id_fkey/i.test(message)) {
            return tNow('ui.store.order.productGone');
        }
        return message || tNow('ui.store.unknownError');
    };

    // Whether this store has run migrations/add_order_status_function.sql, asked
    // with the smallest function it adds (it only reads its argument). Asked
    // before an edit writes anything it would then need those functions for, so
    // a store that hasn't run it refuses the edit up front instead of half-saving
    // it. Remembered once found; a network error is not taken as "missing" (the
    // real call then reports it).
    const orderFunctionsReadyRef = useRef(false);
    const orderFunctionsReady = async (): Promise<boolean> => {
        if (orderFunctionsReadyRef.current) return true;
        const { error } = await supabase.rpc('order_status_holds_stock', { p_status: 'Pending' });
        if (error && isRpcMissingError(error)) return false;
        if (!error) orderFunctionsReadyRef.current = true;
        return true;
    };

    // Whether this store has run migrations/add_order_payment_functions.sql
    // (creating orders, payment saves, deletes and the restock payment side).
    // Same contract as orderFunctionsReady above.
    const paymentFunctionsReadyRef = useRef(false);
    const paymentFunctionsReady = async (): Promise<boolean> => {
        if (paymentFunctionsReadyRef.current) return true;
        const { error } = await supabase.rpc('order_payment_functions_ready');
        if (error && isRpcMissingError(error)) return false;
        if (!error) paymentFunctionsReadyRef.current = true;
        return true;
    };

    // A Salesman never books money: on a store that holds payment claims, a
    // save that would book a deposit or payment (Deposit/Paid, a larger deposit
    // or received amount, or a ledger posting) is refused here, whatever page
    // it came from (Bulk Edit, Payment Tracking, Orders Management 2, the
    // order form). Their deposit/payment goes on the order form, where it waits
    // as a claim for Admin, Customer Care or an Accountant to confirm.
    const SALESMAN_NO_BOOKING_MESSAGE = () => tNow('ui.store.order.salesmanNoBooking');
    // PdFee books the delivery fee as income, so it counts too.
    const BOOKING_STATUSES = ['Deposit', 'Paid', 'Settled', 'Paid/Settled', 'Collected', 'PdFee'];
    const salesmanBooksMoney = (u: Partial<Sale>, ex?: Sale): boolean => {
        const status = (u.paymentStatus as string | undefined) ?? (ex?.paymentStatus as string | undefined);
        if (u.paymentStatus && BOOKING_STATUSES.includes(u.paymentStatus) && u.paymentStatus !== ex?.paymentStatus) return true;
        if (u.depositAmount !== undefined && u.depositAmount > (ex?.depositAmount || 0) + 0.005) return true;
        if (u.amountReceived !== undefined && status && BOOKING_STATUSES.includes(status) && u.amountReceived > (ex?.amountReceived || 0) + 0.005) return true;
        if (u.postToLedger === true) return true;
        // Get File for a courier ticked in Sales Setup books the receipt.
        if (u.paymentStatus === 'Get File' && ex?.paymentStatus !== 'Get File'
            && getFileBooksCod(config.codGetFileCompanies, u.shipping?.company ?? ex?.shipping?.company)) return true;
        return false;
    };

    // Whether this store has run migrations/add_payment_claim.sql (the column
    // that holds a Salesman's unconfirmed deposit/payment). Until it has, a
    // Salesman's payment is booked immediately, as before. A yes is cached for
    // the session; a no for two minutes (the owner may run it meanwhile).
    // Only a missing column counts as no: any other error (network, expired
    // session) answers yes, so a hiccup never lets a Salesman book money.
    const paymentClaimsReadyRef = useRef<{ ready: boolean; missingAt: number }>({ ready: false, missingAt: 0 });
    const paymentClaimsReady = async (): Promise<boolean> => {
        const st = paymentClaimsReadyRef.current;
        if (st.ready) return true;
        if (st.missingAt && Date.now() - st.missingAt < 120_000) return false;
        const { error } = await supabase.from('sales').select('payment_claim').limit(1);
        if (!error) { st.ready = true; return true; }
        const msg = `${(error as { code?: string }).code || ''} ${error.message || ''}`;
        if (/42703|PGRST204|payment_claim/i.test(msg) && /does not exist|schema cache|could not find|42703|PGRST204/i.test(msg)) {
            st.missingAt = Date.now();
            return false;
        }
        return true;
    };

    // Stock values a database function returned, applied to the cached products.
    const applyStockMap = (stock: Record<string, number> | null | undefined) => {
        if (!stock || Object.keys(stock).length === 0) return;
        setProducts(prev => prev.map(p => stock[p.id] !== undefined ? { ...p, stock: Number(stock[p.id]) } : p));
        setProductsUpdatedAt(Date.now());
    };

    // Who and when, for the database functions: the edit stamp, the stock
    // records' author and the local day they are dated.
    const orderStockFields = (now: string): Record<string, unknown> => ({
        now,
        movement_date: getLocalYYYYMMDD(),
        created_by: currentUser?.id || 'unknown',
        added_by: currentUser?.name || 'System',
        ...(currentUser ? { last_edited_at: now, last_edited_by: currentUser.name } : {}),
    });

    type RestockRow = { id: string; product_id: string; quantity: number; cost: number; date: string; added_by: string; note: string };

    // The payment side of a restock, for orders the database has just restocked
    // (it does the stock, the return records and the ReStock status in one go):
    // a previously-Paid order's income and its draft journal entry are removed,
    // and the payment goes to Cancel (a PdFee order keeps PdFee — the delivery
    // fee was collected and stays booked).
    const applyRestockPaymentSide = async (orderIds: string[], now: string) => {
        // One database transaction (apply_restock_payment_side): a
        // previously-Paid order's income row is removed by its ORDER LINK only
        // (never the old customer-name + amount match, which could delete a
        // sibling order's income), its Draft journal entry goes with it (a
        // Posted one stays, with a notice), Received and settle date are
        // reset, and the payment goes to Cancel (a PdFee order keeps PdFee —
        // the delivery fee was collected and stays booked).
        const { data, error } = await rpcWithSession('apply_restock_payment_side', { p_ids: orderIds, p_fields: { today: getLocalYYYYMMDD() } });
        if (error) throw new Error(tNow('ui.store.order.restockPaymentFailed', { error: orderPaymentRpcMessage(error) }));
        const res = (data || {}) as { cancelled?: string[]; paid_reset?: string[]; transactions_removed?: string[]; notices?: string[] };

        const removedTxnIds = res.transactions_removed || [];
        if (removedTxnIds.length > 0) {
            setTransactions(prev => prev.filter(t => !removedTxnIds.includes(t.id)));
        }

        const cancelledIds = new Set(res.cancelled || []);
        const paidOrderIds = res.paid_reset || [];

        // Local State Update
        setSales(prev => prev.map(sale =>
            orderIds.includes(sale.id)
            ? {
                ...sale,
                paymentStatus: cancelledIds.has(sale.id) ? 'Cancel' : sale.paymentStatus,
                // The database clears the COD flag with the receipt (a stale
                // true here would tick a later Settle form's COD box).
                ...(paidOrderIds.includes(sale.id) ? { amountReceived: 0, settleDate: undefined, codCollected: false, getFileBooked: false } : {}),
                lastEditedAt: currentUser ? now : sale.lastEditedAt,
                lastEditedBy: currentUser ? currentUser.name : sale.lastEditedBy,
                shipping: { ...(sale.shipping || { company: '', trackingNumber: '', cost: 0 }), status: 'ReStock' as any }
            }
            : sale
        ));

        if (res.notices && res.notices.length > 0) {
            alert(res.notices.join('\n'));
        }

        dispatchActivity({
            action: 'stock_restock',
            description: `Restocked ${orderIds.length} order${orderIds.length === 1 ? '' : 's'}: ${orderIds.map(id => '#' + id.slice(0, 8)).join(', ')}`,
            userId: currentUser?.id,
            userName: currentUser?.name,
            metadata: { orderIds }
        });
    };

    // The restock records the database wrote, added to the cached history.
    const addRestockRows = (rows: RestockRow[] | null | undefined) => {
        if (!rows || rows.length === 0) return;
        setRestocks(prev => [...rows.map(r => ({
            id: r.id,
            productId: r.product_id,
            quantity: Number(r.quantity),
            cost: Number(r.cost),
            date: r.date,
            addedBy: r.added_by,
            note: r.note
        })), ...prev]);
    };

    // Resolves true when the order is now at the status (or was already there
    // and the tracking/courier were saved), false when the change was refused
    // or failed — the user has been told why (opts.onRefused: handed the reason
    // instead of an alert, for bulk runs that report a count), and nothing of it was written.
    //
    // opts.skipDispatchGuard: for updateOrder, which has already run the same
    // post-dispatch check (or forces Delivered for Get File) before delegating here.
    // opts.shownStatus: the status the caller's screen showed. When the caller sends
    // that same status back (a tracking-only save) but the order has moved on since,
    // the real status is kept instead of being reverted.
    // opts.expectedStatus: the status the caller decided from (updateOrder's own
    // fresh read); refused if the order has moved on since.
    // opts.customer: the customer as saved in the same edit, for the stock records.
    const updateOrderStatus = async (id: string, requestedStatus: NonNullable<Sale['shipping']>['status'], trackingNumber?: string, shippingCompany?: string, opts?: { skipDispatchGuard?: boolean; shownStatus?: string; expectedStatus?: string; onRefused?: (message: string) => void; customer?: { name?: string; phone?: string } }): Promise<boolean> => {
        const refuse = (message: string) => {
            if (opts?.onRefused) opts.onRefused(message);
            else alert(message);
            return false;
        };
        // Every decision below keys off the status BEFORE this change, and this
        // tab's copy can be out of date (no realtime sync). Read it from the
        // database; the database function then refuses if it moves again before
        // the change lands (a double click, a retry, another device).
        const { data: freshOrderRow, error: freshOrderErr } = await supabase
            .from('sales')
            .select('shipping_status, tracking_number')
            .eq('id', id)
            .single();
        if (freshOrderErr || !freshOrderRow) {
            console.error('Could not read current status before changing it:', freshOrderErr?.message);
            return refuse(tNow('ui.store.order.statusVerifyFailed'));
        }
        const freshStatus: string = freshOrderRow.shipping_status || 'Pending';
        const status = (opts?.shownStatus !== undefined && requestedStatus === opts.shownStatus && freshStatus !== requestedStatus
            ? freshStatus
            : requestedStatus) as NonNullable<Sale['shipping']>['status'];
        // The status the change was decided from: what the caller says it expects,
        // else the status its screen showed when it asked for a different one,
        // else (a caller that doesn't say) the status just read.
        const expectedStatus = opts?.expectedStatus !== undefined
            ? (opts.expectedStatus || 'Pending')
            : (opts?.shownStatus !== undefined && requestedStatus !== opts.shownStatus ? (opts.shownStatus || 'Pending') : freshStatus);
        // A real change asked for from a screen that is out of date (the order has
        // moved on since it was shown) is refused, not applied on top of the
        // status someone else set. Same message as the database's own check.
        if (status !== freshStatus && expectedStatus !== freshStatus) {
            setSalesUpdatedAt(Date.now());
            return refuse(tNow('ui.store.order.changedElsewhere', { status: orderStatusText(freshStatus) }));
        }

        // Already at the target status: no transition and no alert (bulk selections
        // routinely mix rows already there). Carry on so a tracking number or courier
        // passed with it is still saved.
        if (POST_DISPATCH_STATUSES.includes(status) && !opts?.skipDispatchGuard && freshStatus !== status) {
            const currentStatus = freshStatus;
            if (!canEnterPostDispatch(currentStatus, status)) {
                if (currentUser?.roleId !== 'admin') return refuse(POST_DISPATCH_BLOCKED_MESSAGE(currentStatus, status));
                if (!confirm(ADMIN_FORCE_STATUS_MESSAGE(currentStatus, status))) return false;
            }
        }

        // Returned -> ReStock means the goods are back on the shelf: the Restock
        // flow (stock, return records, payment Cancel and income cleanup). It
        // needs the Restock permission, and only a Returned order can be restocked.
        const restocking = status === 'ReStock' && freshStatus !== 'ReStock';
        if (restocking && freshStatus !== 'Returned') {
            return refuse(tNow('ui.store.order.onlyReturningRestock', { status: orderStatusText(freshStatus) }));
        }
        if (restocking && !hasPermission('restock_orders')) {
            return refuse(tNow('ui.store.order.noRestockPermission'));
        }
        // The payment side of a restock (income cleanup, payment Cancel) needs
        // the payment functions; refuse before any stock moves.
        if (restocking && !(await paymentFunctionsReady())) {
            return refuse(ORDER_PAYMENT_FUNCTIONS_MISSING_MESSAGE());
        }

        const now = new Date().toISOString();
        const editorName = currentUser?.name;
        const cachedOrder = sales.find(s => s.id === id);
        const fields: Record<string, unknown> = {
            ...orderStockFields(now),
            customer_name: opts?.customer?.name || undefined,
            customer_phone: opts?.customer?.phone || undefined,
            fallback_customer_name: cachedOrder?.customer?.name || undefined,
            fallback_customer_phone: cachedOrder?.customer?.phone || undefined,
        };
        // A defined check, not truthy: '' is a legitimate value now that
        // Orders Management 2's drawer lets staff deliberately clear a
        // tracking number.
        if (trackingNumber !== undefined) fields.tracking_number = trackingNumber;
        if (shippingCompany) fields.shipping_company = shippingCompany;

        let res: { stock?: Record<string, number>; restocked?: string[]; restocks?: RestockRow[] } = {};
        if (status === freshStatus) {
            // No transition (a tracking/courier save, or a status already there):
            // nothing moves stock, so a plain write of those fields, which also
            // works on a store that hasn't run the migration yet. The status itself
            // is not written, so a change made since the read above is kept.
            const plain: Record<string, unknown> = {};
            if (trackingNumber !== undefined) plain.tracking_number = trackingNumber;
            if (shippingCompany) plain.shipping_company = shippingCompany;
            if (currentUser) {
                plain.last_edited_at = now;
                plain.last_edited_by = currentUser.name;
            }
            if (Object.keys(plain).length > 0) {
                const { error: plainErr } = await supabase.from('sales').update(plain).eq('id', id);
                if (plainErr) {
                    console.error('Failed to save the shipping details:', plainErr);
                    setSalesUpdatedAt(Date.now());
                    return refuse(tNow('ui.store.order.shippingSaveFailed', { error: plainErr.message }));
                }
            }
        } else {
            // Status, stock, inventory items, stock-out records (and for a restock the
            // return records) in one database transaction: all of it or none of it.
            const { data: result, error: rpcError } = await rpcWithSession('set_order_shipping_status', {
                p_order_id: id,
                p_expected_status: expectedStatus,
                p_new_status: status,
                p_fields: fields,
            });
            if (rpcError) {
                console.error('Failed to update order status:', rpcError);
                setSalesUpdatedAt(Date.now());
                return refuse(orderRpcMessage(rpcError));
            }
            res = (result || {}) as typeof res;
            applyStockMap(res.stock);
        }

        setSales(prev => prev.map(sale => {
            if (sale.id === id) {
                return {
                    ...sale,
                    lastEditedAt: editorName ? now : sale.lastEditedAt,
                    lastEditedBy: editorName ? editorName : sale.lastEditedBy,
                    shipping: {
                        ...(sale.shipping || {
                            company: '',
                            trackingNumber: '',
                            cost: 0,
                            staffId: '',
                            staffName: '',
                            status: 'Pending'
                        }),
                        status,
                        trackingNumber: trackingNumber ?? (sale.shipping?.trackingNumber || ''),
                        company: shippingCompany || (sale.shipping?.company || '')
                    }
                };
            }
            return sale;
        }));

        if (restocking) {
            addRestockRows(res.restocks);
            try {
                await applyRestockPaymentSide([id], now);
            } catch (e) {
                // The restock itself is done; only the payment step is left.
                console.error('Restock payment step failed:', e);
                alert(e instanceof Error ? e.message : String(e));
            }
            setProductsUpdatedAt(Date.now());
            setSalesUpdatedAt(Date.now());
            return true;
        }

        const oldTracking = freshOrderRow.tracking_number || '';
        if (trackingNumber !== undefined && trackingNumber !== oldTracking) {
            dispatchActivity({
                action: 'order_updated',
                description: `Tracking ID updated for Order #${id.slice(0, 8)}`,
                userId: currentUser?.id,
                userName: currentUser?.name,
                metadata: {
                    orderId: id,
                    oldTracking,
                    newTracking: trackingNumber
                }
            });
        }

        setSalesUpdatedAt(Date.now());
        if (freshStatus !== status) {
            dispatchActivity({ action: 'order_status', description: `Order #${id.slice(0, 8)} status → ${status}`, userId: currentUser?.id, userName: currentUser?.name, metadata: { orderId: id, status } });
        }
        return true;
    };

    // Replaces an order's items. When its goods are already out of stock, the
    // database moves stock by the difference per product and changes the newest
    // stock-out generation (the shipment being edited) to match, in the same
    // transaction as the item replace, so un-shipping, deleting or restocking
    // later reverses exactly what left — and a failure keeps the old items.
    //
    // statusNow: the order's shipping status at this point of the save. On a store
    // that hasn't run the migration, an order whose goods are still on hand gets
    // its items replaced the way it always was (delete, then insert): no stock
    // moves for it, so it needs no database function.
    const replaceOrderItems = async (orderId: string, items: Sale['items'], statusNow: string) => {
        const { data, error } = await rpcWithSession('edit_order_items', {
            p_order_id: orderId,
            p_items: items.map(item => ({ id: item.id || null, name: item.name, price: item.price, quantity: item.quantity, image: item.image ?? null })),
            p_fields: { created_by: currentUser?.id || 'unknown' },
        });
        if (error && isRpcMissingError(error) && !holdsOrderStock(statusNow)) {
            const { error: deleteError } = await supabase.from('sale_items').delete().eq('sale_id', orderId);
            if (deleteError) throw deleteError;
            const { error: insertError } = await supabase.from('sale_items').insert(items.map(item => ({
                id: generateUUID(),
                sale_id: orderId,
                product_id: item.id,
                name: item.name,
                price: item.price,
                quantity: item.quantity,
                image: item.image
            })));
            if (insertError) throw insertError;
            return;
        }
        if (error) throw new Error(orderRpcMessage(error));
        const res = (data || {}) as { stock?: Record<string, number>; missing?: string[] };
        applyStockMap(res.stock);
        if (res.missing && res.missing.length > 0) {
            alert(tNow('ui.store.order.stockNotUpdated', { products: res.missing.join(', ') }));
        }
    };

    // Resolves false when not everything was saved (the user has been told why):
    // a refusal (a stale screen, a payment or status changed elsewhere, a store
    // without the migration, a shipping status change the database refused) saves
    // nothing; a write that fails part-way leaves what was written before it.
    const updateOrder = async (id: string, updates: Partial<Sale>, opts?: OrderMoneyOpts): Promise<boolean> => {
        // Find existing order BEFORE local update for checking status change
        let existingOrder = sales.find(s => s.id === id);

        if (!existingOrder) {
            const { data } = await supabase.from('sales').select('*').eq('id', id).single();
            if (data) {
                existingOrder = mapSaleEntity(data) as any;
            }
        }

        if (currentUser?.roleId === 'salesman' && salesmanBooksMoney(updates, existingOrder) && await paymentClaimsReady()) {
            // Deposit, Paid or PdFee on an unbooked order: nothing books —
            // the save becomes the same gray claim the order form writes,
            // and waits for Admin, Customer Care or an Accountant to
            // confirm it. Anything else (Collected, a booked order's money,
            // a courier-ticked Get File) is refused as before.
            const claim = salesmanClaimFor(updates, existingOrder, currentUser?.name || 'Salesman', opts?.money);
            if (claim) {
                stripClaimBookingFields(updates);
                updates.paymentClaim = claim;
                opts = undefined;
                alert(tNow('ui.store.order.claimSaved', {
                    status: tNow('dashboard2.pay.' + claim.status), amount: claim.amount.toFixed(2),
                }));
            } else {
                alert(SALESMAN_NO_BOOKING_MESSAGE());
                setSalesUpdatedAt(Date.now());
                return false;
            }
        }

        // The stock-movement block at the end keys off the status BEFORE this update.
        // The local cache can be stale: the status badges run updateOrderStatus (which
        // owns stock + ledger) and then this function for payment side-effects with
        // the same target status — by then the cache still shows the pre-transition
        // status, and replaying the transition here would delete a second movement
        // generation. Read the DB so an already-applied transition reads as a no-op.
        //
        // Also read when the items change (stock follows them on a shipped order)
        // and for the payment statuses that move shipping (Cancel/PdFee -> Pending,
        // Get File / Collected -> Delivered): those decisions need the real status too.
        let shippingStatusBeforeUpdate = existingOrder?.shipping?.status;
        const movesShipping = updates.paymentStatus === 'Cancel' || updates.paymentStatus === 'PdFee' || updates.paymentStatus === 'Get File' || updates.paymentStatus === 'Collected';
        if (updates.shipping?.status || (updates.items && updates.items.length > 0) || movesShipping) {
            const { data: freshStatusRow, error: freshStatusErr } = await supabase.from('sales').select('shipping_status').eq('id', id).single();
            if (freshStatusErr || !freshStatusRow) {
                alert(tNow('ui.store.order.statusUnconfirmed'));
                return false;
            }
            shippingStatusBeforeUpdate = freshStatusRow.shipping_status || 'Pending';
        }

        // Same rule as updateOrderStatus — this is a second way in (including the bulk
        // edit path, which calls through here per order), so it needs the same guard.
        //
        // Only an actual *change* is rejected here. Saving an edit to a delivered order
        // re-sends its current status unchanged, and treating that as a transition would
        // make every delivered order impossible to edit. Compared against the FRESH
        // status read above, not the cached one — the badges run updateOrderStatus
        // first and then this function with the same target, and the stale cache made
        // that second call read as a brand-new transition (re-prompting an admin who
        // had just confirmed a forced change).
        if (updates.shipping?.status && POST_DISPATCH_STATUSES.includes(updates.shipping.status)) {
            const currentStatus = shippingStatusBeforeUpdate || 'Pending';
            const isRealChange = currentStatus !== updates.shipping.status;
            if (isRealChange && !canEnterPostDispatch(currentStatus, updates.shipping.status)) {
                if (currentUser?.roleId !== 'admin') {
                    alert(POST_DISPATCH_BLOCKED_MESSAGE(currentStatus, updates.shipping.status));
                    return false;
                }
                if (!confirm(ADMIN_FORCE_STATUS_MESSAGE(currentStatus, updates.shipping.status))) return false;
            }
        }

        // Every income and ledger decision below keys off the order's payment state,
        // and this tab's copy can be out of date (no realtime sync) — deciding from
        // it booked sales twice. Use the real state, then claim the change with a
        // compare-and-set so of two racing saves only one can book.
        // Collected is booked as the courier's COD, like Paid (set_order_payment).
        const PAID_STATUSES = ['Paid', 'Settled', 'Paid/Settled', 'Collected'];
        let freshPayment: Partial<Sale> | null = null;
        const expectedPaymentStatus = updates.expectedPaymentStatus;
        delete updates.expectedPaymentStatus;
        const expectedShippingStatus = updates.expectedShippingStatus;
        delete updates.expectedShippingStatus;
        type PaymentRow = { payment_status: string | null; deposit_amount: number | null; amount_received: number | null; settle_date: string | null; payment_method: string | null };
        const paymentColumns = 'payment_status, deposit_amount, amount_received, settle_date, payment_method, total';
        const toLocal = (row: PaymentRow): Partial<Sale> => ({
            paymentStatus: row.payment_status as Sale['paymentStatus'],
            depositAmount: Number(row.deposit_amount) || 0,
            amountReceived: Number(row.amount_received) || 0,
            settleDate: row.settle_date || undefined,
            paymentMethod: row.payment_method as Sale['paymentMethod'],
        });
        // The payment row as read below, and whether this save's payment change
        // still has to be claimed (done after the shipping plan is checked).
        let paymentRow: PaymentRow | null = null;
        if (updates.paymentStatus !== undefined) {
            const { data: freshRow, error: freshErr } = await supabase.from('sales').select(paymentColumns).eq('id', id).single();
            if (freshErr || !freshRow) {
                if (opts?.noticeSink) opts.noticeSink.push(tNow('ui.store.order.paymentUnconfirmed'));
                else alert(tNow('ui.store.order.paymentUnconfirmed'));
                return false;
            }
            paymentRow = freshRow as PaymentRow;
            freshPayment = toLocal(freshRow);
            if (existingOrder) existingOrder = { ...existingOrder, ...freshPayment };

            // The screen's new total assumed a deposit and total that have
            // since changed (another tab, another user): refuse, nothing saved.
            const expectMoney = opts?.expectMoney;
            if (expectMoney && (Math.abs((Number(freshRow.deposit_amount) || 0) - expectMoney.deposit) > 0.005
                || Math.abs((Number((freshRow as { total?: number | null }).total) || 0) - expectMoney.total) > 0.005)) {
                setSales(prev => prev.map(s => s.id === id ? { ...s, ...freshPayment, total: Number((freshRow as { total?: number | null }).total) || 0 } : s));
                setSalesUpdatedAt(Date.now());
                if (opts?.noticeSink) opts.noticeSink.push(tNow('ui.store.order.moneyChangedElsewhere'));
                else alert(tNow('ui.store.order.moneyChangedElsewhere'));
                return false;
            }

            const shownStatus = expectedPaymentStatus === undefined ? undefined : (expectedPaymentStatus || 'Unpaid');
            const currentStatus = freshRow.payment_status || 'Unpaid';

            // Leaving Paid removes the booked income and journal entry, so it needs
            // someone who could see the order was Paid.
            if (shownStatus !== undefined && updates.paymentStatus !== shownStatus && !PAID_STATUSES.includes(shownStatus) && PAID_STATUSES.includes(currentStatus) && !PAID_STATUSES.includes(updates.paymentStatus)) {
                setSales(prev => prev.map(s => s.id === id ? { ...s, ...freshPayment } : s));
                setSalesUpdatedAt(Date.now());
                if (opts?.noticeSink) opts.noticeSink.push(tNow('ui.store.order.justMarked', { status: orderStatusText(currentStatus) }));
                else alert(tNow('ui.store.order.justMarked', { status: orderStatusText(currentStatus) }));
                return false;
            }

            // An edit form opened before someone else recorded a payment, saved
            // with the status left alone: that must not undo the payment.
            if (shownStatus !== undefined && (updates.paymentStatus || 'Unpaid') === shownStatus && currentStatus !== shownStatus) {
                delete updates.paymentStatus;
                delete updates.amountReceived;
                delete updates.settleDate;
                delete updates.paymentMethod;
                delete updates.depositAmount;
                delete updates.depositDate;
                delete updates.depositMethod;
            }

            // Moving an order back to Unpaid clears its Pay By: no money was
            // taken, so the method it showed no longer applies. Only on a real
            // change — Pay By set on an order that is already Unpaid is kept.
            if (updates.paymentStatus === 'Unpaid' && currentStatus !== 'Unpaid') {
                updates.paymentMethod = '' as Sale['paymentMethod'];
            }

        }

        // What this save does to the shipping status. Only a real payment change
        // moves shipping. A form re-saving an order that is already Cancel or Get
        // File (to fix a phone number, say) sends that status back unchanged, and
        // must not re-apply the shipping move: that re-deducted stock or reverted a
        // status someone had since corrected.
        //
        // Cancel / PdFee (Paid for Delivery Fee, treated the same — the order itself
        // isn't fulfilled, only the delivery fee was paid): when the caller ALSO sets
        // a shipping status (the Returned / Cancelled / ReStock transitions cancel
        // payment as a side effect and pass their own status), that status is kept.
        // Otherwise only an order whose goods are still here goes back to Pending. A
        // Shipped or Delivered order goes to Returned instead: the goods are with the
        // courier or the customer and stay counted out until they are restocked
        // (Returns & Restocks lists it). Resetting it to Pending put them back "in
        // stock" on paper only.
        //
        // Get File / booked Collected: Delivered. If the order never shipped, the
        // stock-out is recorded now (entering Delivered from an on-hand status is
        // the goods leaving — the booked money must match goods that left). Not
        // for a restocked or cancelled order: its goods are on the shelf, and
        // flipping it to Delivered would take them out again. A plain Collected
        // (Sales Setup's collectedStatusOnly: books nothing) moves no stock and
        // leaves the order status alone.
        //
        // A form echoes the status it was showing (expectedShippingStatus). When the
        // database has moved on since (someone shipped it meanwhile), sending that
        // same status back is not a request to move it back: the real status is
        // kept. Callers that don't say what they showed are taken at their word.
        const planShipping = (paymentChanging: boolean) => {
            let shipping = updates.shipping;
            let forced = false;
            if (!paymentChanging) {
                // nothing to move
            } else if (updates.paymentStatus === 'Cancel' || updates.paymentStatus === 'PdFee') {
                if (!updates.shipping?.status) {
                    const currentShippingStatus = shippingStatusBeforeUpdate || 'Pending';
                    if (isStockConsumed(currentShippingStatus)) {
                        shipping = { ...(existingOrder?.shipping || {}), status: 'Returned' } as Sale['shipping'];
                        forced = true;
                    } else if (!['Returned', 'Cancelled', 'ReStock'].includes(currentShippingStatus)) {
                        shipping = { ...(existingOrder?.shipping || {}), status: 'Pending' } as Sale['shipping'];
                        forced = true;
                    }
                }
            } else if ((updates.paymentStatus === 'Get File'
                || (updates.paymentStatus === 'Collected' && !retailDepositDefaults.collectedStatusOnly))
                && !['ReStock', 'Cancelled'].includes(shippingStatusBeforeUpdate || '')) {
                shipping = { ...(existingOrder?.shipping || {}), ...(updates.shipping || {}), status: 'Delivered' } as Sale['shipping'];
                forced = true;
            }
            if (shipping?.status && shippingStatusBeforeUpdate !== undefined && !forced && expectedShippingStatus !== undefined) {
                const shownShippingStatus = expectedShippingStatus || 'Pending';
                if (shipping.status === shownShippingStatus && shipping.status !== shippingStatusBeforeUpdate) {
                    shipping = { ...shipping, status: shippingStatusBeforeUpdate as NonNullable<Sale['shipping']>['status'] };
                }
            }
            const to = shipping?.status && shippingStatusBeforeUpdate !== undefined && shipping.status !== shippingStatusBeforeUpdate
                ? shipping.status
                : null;
            return { shipping, forced, to };
        };
        const paymentChangingNow = () => updates.paymentStatus !== undefined && freshPayment !== null
            && updates.paymentStatus !== (freshPayment.paymentStatus || 'Unpaid');
        let shippingPlan = planShipping(paymentChangingNow());

        // Everything that can refuse this save is checked before anything is
        // written, so a refusal saves nothing. A status change asked for from a
        // screen that is out of date (the order moved on since it was shown) is
        // refused rather than applied on top of the status someone else set.
        if (shippingPlan.to && !shippingPlan.forced && expectedShippingStatus !== undefined && (expectedShippingStatus || 'Pending') !== shippingStatusBeforeUpdate) {
            setSalesUpdatedAt(Date.now());
            alert(tNow('ui.store.order.changedElsewhere', { status: orderStatusText(shippingStatusBeforeUpdate || 'Pending') }));
            return false;
        }
        // A status change, or an item edit on an order whose goods are out of
        // stock, needs the database functions; a store that hasn't run the
        // migration refuses the whole save here.
        const holdsStockForItems = holdsOrderStock(shippingPlan.to || shippingStatusBeforeUpdate || 'Pending');
        if ((shippingPlan.to || (updates.items && updates.items.length > 0 && holdsStockForItems)) && !(await orderFunctionsReady())) {
            alert(ORDER_FUNCTIONS_MISSING_MESSAGE());
            return false;
        }

        // Whether this save touches the payment side at all — computed after
        // the screen checks above, which may have dropped the payment fields.
        // Every payment save runs as ONE database transaction
        // (set_order_payment, below); a store that hasn't run the migration
        // refuses the whole save here, before anything is written.
        const hasPaymentFields = () => updates.paymentStatus !== undefined || updates.amountReceived !== undefined
            || updates.settleDate !== undefined || updates.paymentMethod !== undefined
            || updates.depositAmount !== undefined || updates.depositDate !== undefined
            || updates.depositMethod !== undefined || updates.depositAccountId !== undefined
            || updates.depositAccountName !== undefined || updates.postToLedger !== undefined
            || updates.codCollected !== undefined || updates.codHolder !== undefined;
        if (hasPaymentFields() && !(await paymentFunctionsReady())) {
            alert(ORDER_PAYMENT_FUNCTIONS_MISSING_MESSAGE());
            return false;
        }

        // 2b. A real shipping status change goes through updateOrderStatus, which
        // owns stock: the database moves products.stock, inventory items and the
        // stock-out records together with the status, in one transaction, and
        // only if the order is still at the status read above. Runs before the
        // payment side (income, journal entries) and the sales row below, and
        // before the items are rewritten, so it reverses the items that left. If
        // it is refused, nothing has been written yet and nothing else is
        // written: payment and shipping never end up out of step.
        if (shippingPlan.to) {
            const moved = await updateOrderStatus(id, shippingPlan.to, undefined, shippingPlan.shipping?.company || undefined, {
                skipDispatchGuard: true,
                expectedStatus: shippingStatusBeforeUpdate,
                // The customer from this same save, so the stock records name them
                // (the sales row is written after this).
                customer: updates.customer ? { name: updates.customer.name, phone: updates.customer.phone } : undefined,
            });
            if (!moved) {
                setSalesUpdatedAt(Date.now());
                return false;
            }
        }
        if (shippingPlan.shipping !== undefined) updates.shipping = shippingPlan.shipping;

        // The payment side — status, money columns, income rows and journal
        // entries — is saved by the database in ONE transaction
        // (set_order_payment): a failure or refusal saves none of it, and the
        // income row this save may create carries a retry id, so a save whose
        // reply was lost is reported as already booked instead of booked
        // twice. Runs AFTER the shipping change above: a refused shipping
        // change saves nothing at all, and a refused payment leaves a
        // completed, consistent shipping change (never a claimed payment
        // without its stock move).
        // Set once a non-Unpaid payment status has been saved: clears a
        // Salesman's unconfirmed payment claim with the sales row below.
        let clearClaimAfterPayment = false;
        if (hasPaymentFields()) {
            const pUpdates: Record<string, unknown> = {};
            if (updates.paymentStatus !== undefined) pUpdates.payment_status = updates.paymentStatus;
            if (updates.amountReceived !== undefined) pUpdates.amount_received = updates.amountReceived;
            if (updates.settleDate !== undefined) pUpdates.settle_date = updates.settleDate || '';
            if (updates.paymentMethod !== undefined) pUpdates.payment_method = updates.paymentMethod;
            if (updates.depositAmount !== undefined) pUpdates.deposit_amount = updates.depositAmount;
            if (updates.depositDate !== undefined) pUpdates.deposit_date = updates.depositDate || '';
            if (updates.depositMethod !== undefined) pUpdates.deposit_method = updates.depositMethod || '';
            if (updates.depositAccountId !== undefined) pUpdates.deposit_account_id = updates.depositAccountId || '';
            if (updates.depositAccountName) pUpdates.deposit_account_name = updates.depositAccountName;
            if (updates.postToLedger === true) pUpdates.post_to_ledger = true;
            if (updates.receiptReference !== undefined) pUpdates.reference = updates.receiptReference || '';
            if (updates.receiptNotes !== undefined) pUpdates.notes = updates.receiptNotes || '';
            if (updates.customer?.name) pUpdates.customer_name = updates.customer.name;
            if (updates.customer?.phone) pUpdates.customer_phone = updates.customer.phone;
            if (updates.shipping?.company) pUpdates.shipping_company = updates.shipping.company;
            // "The courier collected this order's money": a receipt booked by
            // this save debits 1210 COD receivable instead of the cash/bank
            // account (migrations/add_cod_receivable.sql); the account picked
            // below is still sent — it is where the remittance will land.
            if (updates.codCollected !== undefined) pUpdates.cod_collected = updates.codCollected === true;
            // Who holds the COD money ('courier' / 'deliveryman', the
            // Collected popup's choice): stored on the order and picked up
            // by the booking and the Paid->Collected repoint.
            if (updates.codHolder !== undefined) pUpdates.cod_holder = updates.codHolder || '';
            // The riel details of the money this save books or corrects, with
            // the income category they belong to: the database writes them to
            // the corrected row and its ledger entry (a Draft rewritten, a
            // Posted one's TX-<tx>-ADJ in riel at the row's rate) on a store
            // that has the columns; the tagging below still covers the rest.
            if (opts?.money) {
                pUpdates.money = {
                    currency: opts.money.currency,
                    original_amount: opts.money.original_amount,
                    exchange_rate: opts.money.exchange_rate,
                    ...(opts.money.category ? { category: opts.money.category } : {}),
                };
            }
            // The deposit this save decided from (the fresh read above): the
            // database refuses when the stored deposit has moved since, so a
            // second stale screen can't quietly lower the deposit under the
            // amounts already booked.
            if (updates.depositAmount !== undefined && paymentRow) pUpdates.expected_deposit_amount = Number(paymentRow.deposit_amount) || 0;
            // A Collected order flipped to Paid books nothing new, but the
            // flip re-points the Draft receipt's debit from the COD
            // receivable to a cash/bank account. Resolve WHICH one here, as
            // every booking save does — the Pay By plus Sales Setup's Paid
            // account, in the receipt's currency — so a Cash Pay By lands
            // on Cash on Hand instead of the server's bank-first guess
            // (wp_cash_bank_account knows neither the Cash rule nor the
            // Sales Setup accounts).
            if (pUpdates.cod_collected === false && !pUpdates.deposit_account_id
                && paymentRow?.payment_status === 'Collected'
                && ['Paid', 'Settled', 'Paid/Settled'].includes((pUpdates.payment_status as string) || '')) {
                const flipHint = (pUpdates.payment_method as string) || paymentRow?.payment_method || '';
                // The receipt is riel when the order carries a riel price
                // (the Collected popup set it when riel was typed).
                const flipCur: Currency | undefined = Number(existingOrder?.customKhrAmount) > 0 ? 'KHR' : undefined;
                try {
                    const { cashAccId } = await resolveRetailLedgerAccounts(undefined, flipHint, flipCur, 'Paid');
                    if (cashAccId) pUpdates.deposit_account_id = cashAccId;
                } catch (e) {
                    console.warn('Could not resolve the flip account; the database picks it:', e);
                }
            }
            // Every save that books money names its cash/bank account. With
            // none, the database picks one by name (wp_cash_bank_account); the
            // same pick is made here instead, in the payment's currency, so a
            // USD payment can never land on a riel account (1002/1011) even
            // on a store whose server pick predates add_khr_currency.sql.
            const target = (pUpdates.payment_status as string | undefined) ?? (paymentRow?.payment_status || undefined);
            const booksMoney = pUpdates.payment_status === 'PdFee'
                || (pUpdates.post_to_ledger === true && (target === 'Paid' || target === 'Deposit' || pUpdates.deposit_amount !== undefined));
            if (booksMoney && !pUpdates.deposit_account_id) {
                const hint = target === 'Deposit'
                    ? ((pUpdates.deposit_method as string) || existingOrder?.depositMethod || '')
                    : ((pUpdates.payment_method as string) || paymentRow?.payment_method || '');
                try {
                    const { cashAccId } = await resolveRetailLedgerAccounts(undefined, hint, opts?.money?.currency,
                        // Which status's Sales Setup account applies (Account
                        // by Pay Status): the fee, the deposit, else Paid.
                        pUpdates.payment_status === 'PdFee' ? 'PdFee' : target === 'Deposit' ? 'Deposit' : 'Paid');
                    if (cashAccId) pUpdates.deposit_account_id = cashAccId;
                } catch (e) {
                    console.warn('Could not resolve the cash/bank account; the database picks it:', e);
                }
            }
            // A split settlement: the riel part books on its own row to a
            // riel account; the database refuses it unless it enters Paid.
            if (opts?.split && pUpdates.payment_status === 'Paid') {
                let khrAccId = opts.split.khrAccountId || '';
                if (!khrAccId) {
                    try {
                        const { cashAccId } = await resolveRetailLedgerAccounts(undefined, (pUpdates.payment_method as string) || '', 'KHR', 'Paid');
                        khrAccId = cashAccId || '';
                    } catch (e) {
                        console.warn('Could not resolve the riel account; the database will refuse the split:', e);
                    }
                }
                pUpdates.split = {
                    usd_amount: opts.split.usdAmount,
                    account_id: khrAccId,
                    money: { currency: opts.split.money.currency, original_amount: opts.split.money.original_amount, exchange_rate: opts.split.money.exchange_rate },
                };
            }
            const paySignature = 'pay:' + id + ':' + JSON.stringify(pUpdates);
            const [payTxId, splitTxId] = paymentTxKeys.take(paySignature, 2);
            pUpdates.tx_id = payTxId;
            if (pUpdates.split) (pUpdates.split as Record<string, unknown>).tx_id = splitTxId;
            const { data: payData, error: payErr } = await rpcWithSession('set_order_payment', {
                p_order_id: id,
                // The status this save decided from (the fresh read above): the
                // database refuses if the order has moved on since — the same
                // job the client-side compare-and-set claim used to do.
                p_expected_status: updates.paymentStatus !== undefined && paymentRow ? (paymentRow.payment_status || 'Unpaid') : null,
                p_updates: pUpdates,
                p_fields: {
                    added_by: currentUser?.name || 'System',
                    today: getLocalYYYYMMDD(),
                    // Minutes east of UTC, so settle-day comparisons run on the
                    // user's LOCAL days (localDayOf's job, now in the database).
                    tz_offset_min: -new Date().getTimezoneOffset(),
                    ...(currentUser ? { last_edited_by: currentUser.name, now: new Date().toISOString() } : {}),
                },
            });
            if (payErr) {
                console.error('Failed to save the payment:', payErr);
                if (opts?.noticeSink) opts.noticeSink.push(orderPaymentRpcMessage(payErr));
                else alert(orderPaymentRpcMessage(payErr));
                setSalesUpdatedAt(Date.now());
                return false;
            }
            paymentTxKeys.release(paySignature);
            const payRes = (payData || {}) as {
                skipped?: boolean; already_applied?: boolean;
                payment?: { payment_status?: string | null; amount_received?: number; settle_date?: string | null; payment_method?: string | null; deposit_amount?: number; deposit_date?: string | null; deposit_method?: string | null; cod_collected?: boolean | null; cod_holder?: string | null; get_file_booked?: boolean | null };
                transactions_added?: Transaction[]; transactions_removed?: string[]; notices?: string[];
            };
            if (payRes.payment) {
                freshPayment = {
                    paymentStatus: (payRes.payment.payment_status || 'Unpaid') as Sale['paymentStatus'],
                    amountReceived: Number(payRes.payment.amount_received) || 0,
                    settleDate: payRes.payment.settle_date || undefined,
                    paymentMethod: (payRes.payment.payment_method || undefined) as Sale['paymentMethod'],
                    depositAmount: Number(payRes.payment.deposit_amount) || 0,
                    depositDate: payRes.payment.deposit_date || undefined,
                    depositMethod: payRes.payment.deposit_method || undefined,
                    // Older packs don't return it: the flag the save sent then
                    // stands (undefined leaves the cached order's as it was).
                    ...(typeof payRes.payment.cod_collected === 'boolean' ? { codCollected: payRes.payment.cod_collected } : {}),
                    ...(payRes.payment.cod_holder !== undefined ? { codHolder: payRes.payment.cod_holder || undefined } : {}),
                    ...(typeof payRes.payment.get_file_booked === 'boolean' ? { getFileBooked: payRes.payment.get_file_booked } : {}),
                };
                if (existingOrder) existingOrder = { ...existingOrder, ...freshPayment };
            }
            let addedTxs = payRes.transactions_added || [];
            // Riel details of the money this save booked (the function takes
            // USD only): tag its income row(s) and their journal entries.
            if (opts?.money) {
                addedTxs = await tagOrderMoney(addedTxs, opts.money, payRes.already_applied ? payTxId : undefined);
            }
            if (opts?.split) {
                // The database wrote the riel part's details with the save;
                // tagging the row by its OWN id is the compatibility path (a
                // no-op when the server already did it). Never tagOrderMoney
                // here: both rows share the retail category, and it would
                // tag the dollar row riel too.
                const khrRow = addedTxs.find(t => t.id === splitTxId);
                if (khrRow || payRes.already_applied) {
                    await tagTransactionsAndEntries([splitTxId], opts.split.money);
                    addedTxs = addedTxs.map(t => (t.id === splitTxId ? { ...t, ...opts.split!.money } : t));
                } else if (addedTxs.length > 0) {
                    // An older database pack ignored the split and booked one
                    // dollar row: say so instead of hiding it.
                    alert(tNow('ui.store.splitPackOutdated'));
                }
            }
            if (addedTxs.length > 0) {
                const addedIds = addedTxs.map(t => t.id);
                setTransactions(prev => [...addedTxs, ...prev.filter(t => !addedIds.includes(t.id))]);
            }
            const removedTxs = payRes.transactions_removed || [];
            if (removedTxs.length > 0) {
                setTransactions(prev => prev.filter(t => !removedTxs.includes(t.id)));
            }
            if (payRes.notices && payRes.notices.length > 0) {
                if (opts?.noticeSink) opts.noticeSink.push(...payRes.notices);
                else alert(payRes.notices.join('\n'));
            }
            // A payment status other than Unpaid has now been saved (Deposit/Paid
            // confirming a Salesman's claim, or Get File/PdFee/Cancel replacing
            // it): any claim on the order is done. Decided here, after the save
            // succeeded and from what was saved; checked against the database
            // (not only the cached order, which may predate the claim).
            const savedStatus = (freshPayment?.paymentStatus as string | undefined) ?? (pUpdates.payment_status as string | undefined);
            if (updates.paymentClaim === undefined && savedStatus && savedStatus !== 'Unpaid'
                && (existingOrder?.paymentClaim || await paymentClaimsReady())) {
                clearClaimAfterPayment = true;
            }
            // The columns the function saved are not re-sent below; the local
            // cache takes them from the values it returned.
            delete updates.paymentStatus;
            delete updates.amountReceived;
            delete updates.settleDate;
            delete updates.paymentMethod;
            delete updates.depositAmount;
            delete updates.depositDate;
            delete updates.depositMethod;
            delete updates.depositAccountId;
            delete updates.depositAccountName;
            delete updates.postToLedger;
            delete updates.receiptReference;
            delete updates.receiptNotes;
        }

        // A paid order's customer rename must follow through to its income row:
        // every later lookup (settle-date sync, leaving-Paid cleanup) matches by
        // description, so a row left under the old name would be missed — and the
        // settle-date heal branch would then insert a duplicate income row.
        if (
            updates.customer?.name && existingOrder?.customer?.name &&
            updates.customer.name !== existingOrder.customer.name &&
            PAID_STATUSES.includes(existingOrder.paymentStatus || '') &&
            (updates.paymentStatus === undefined || PAID_STATUSES.includes(updates.paymentStatus || ''))
        ) {
            const oldName = existingOrder.customer.name;
            const newName = updates.customer.name;
            const renameDep = existingOrder.depositAmount || 0;
            const renameMatches = [existingOrder.amountReceived || 0, existingOrder.total];
            if (renameDep > 0) renameMatches.push(Math.max(0, (existingOrder.amountReceived || 0) - renameDep), Math.max(0, existingOrder.total - renameDep));
            // Zero amounts excluded — see the leaving-Paid cleanup above.
            const positiveRenameMatches = renameMatches.filter(a => a > 0);
            if (positiveRenameMatches.length > 0) try {
                const { data: rowToRename } = await supabase.from('transactions')
                    .select('id')
                    .eq('type', 'Income')
                    .in('category', ['លក់រាយ', 'លក់ឥវ៉ាន់'])
                    .eq('description', oldName)
                    .or(positiveRenameMatches.map(a => `amount.eq.${a}`).join(','))
                    .limit(1);
                if (rowToRename && rowToRename.length > 0) {
                    await supabase.from('transactions').update({ description: newName }).eq('id', rowToRename[0].id);
                    setTransactions(prev => prev.map(t => t.id === rowToRename[0].id ? { ...t, description: newName } : t));
                }
            } catch (e) {
                console.error('Failed to rename income row with customer:', e);
            }
        }

        // 1. Optimistic Local Update
        setSales(prev => prev.map(sale =>
            sale.id === id ? { ...sale, ...(freshPayment || {}), ...updates } : sale
        ));

        // Income, ledger entries and payment columns were saved above by
        // set_order_payment, in the same transaction.

        // 2. Prepare DB Updates for 'sales' table
        const dbUpdates: any = {};
        if (updates.total !== undefined) dbUpdates.total = updates.total;
        if (updates.discount !== undefined) dbUpdates.discount = updates.discount;
        if (updates.date !== undefined) dbUpdates.date = updates.date;
        if (updates.salesman !== undefined) dbUpdates.salesman = updates.salesman;
        if (updates.customerCare !== undefined) dbUpdates.customer_care = updates.customerCare;
        if (updates.remark !== undefined) dbUpdates.remark = updates.remark;
        if (updates.returnReason !== undefined) dbUpdates.return_reason = updates.returnReason?.trim() || null;
        if (updates.customKhrAmount !== undefined) dbUpdates.custom_khr_amount = updates.customKhrAmount;
        // A Salesman's unconfirmed payment (set), or its confirmation (null).
        if (updates.paymentClaim !== undefined) dbUpdates.payment_claim = updates.paymentClaim;
        // A payment status was saved above (see clearClaimAfterPayment): the
        // claim is done. A refused payment returned earlier and keeps it.
        else if (clearClaimAfterPayment) {
            dbUpdates.payment_claim = null;
            setSales(prev => prev.map(sale => sale.id === id ? { ...sale, paymentClaim: null } : sale));
        }
        // The payment columns (payment_status, amounts, dates, methods) are
        // written by set_order_payment above, never here: an unconditional
        // write could overwrite a payment recorded elsewhere since.
        if (updates.orderStatus !== undefined) dbUpdates.order_status = updates.orderStatus;
        if (updates.customer !== undefined) {
            dbUpdates.customer_snapshot = updates.customer;
            if (updates.customer.page !== undefined) {
                dbUpdates.page_source = updates.customer.page;
            }
        }
        // Shipping updates. shipping_status is never written here: a real change
        // goes through updateOrderStatus (step 2b), which moves the stock with it
        // in one database transaction, and re-sending the current status would
        // only risk overwriting a change made since the read above.
        if (updates.shipping !== undefined) {
            dbUpdates.shipping_company = updates.shipping.company;
            dbUpdates.tracking_number = updates.shipping.trackingNumber;
            dbUpdates.shipping_cost = updates.shipping.cost;
        }

        // Add Last Edit Info
        const now = new Date().toISOString();
        if (currentUser) {
            dbUpdates.last_edited_at = now;
            dbUpdates.last_edited_by = currentUser.name;
        }

        try {
            // 3. Items: replaced in one database transaction. When the order's goods
            // are out of stock (by its status at that moment), stock moves by what
            // the edit added or removed and the stock-out record is kept in step, so
            // a later cancel, delete or restock reverses what actually left. A
            // failure keeps the old items. Before the sales row below, so a failure
            // here doesn't leave the new total saved over the old items.
            if (updates.items && updates.items.length > 0) {
                await replaceOrderItems(id, updates.items, shippingPlan.to || shippingStatusBeforeUpdate || 'Pending');
            }

            // 4. Update 'sales' table
            if (Object.keys(dbUpdates).length > 0) {
                let { error } = await supabase.from('sales').update(dbUpdates).eq('id', id);
                // Degrade-and-retry for the KH(៛) override, needs migrations/add_sales_custom_khr.sql.
                if (error && /custom_khr_amount/i.test(error.message || '')) {
                    const dbUpdatesWithoutKhr = { ...dbUpdates };
                    delete dbUpdatesWithoutKhr.custom_khr_amount;
                    ({ error } = await supabase.from('sales').update(dbUpdatesWithoutKhr).eq('id', id));
                    if (!error) console.info('Saved without the custom KH(៛) override — run migrations/add_sales_custom_khr.sql to store it');
                }
                // A reason needs migrations/add_sales_return_reason.sql: say so
                // plainly instead of PostgREST's schema-cache message.
                if (error && 'return_reason' in dbUpdates && /return_reason/i.test(error.message || '')) {
                    throw new Error(tNow('ui.store.order.returnReasonMissing'));
                }
                if (error) throw error;
            }

            let loggedSpecific = false;

            if (updates.remark !== undefined && existingOrder && updates.remark !== (existingOrder.remark || '')) {
                dispatchActivity({ 
                    action: 'order_updated', 
                    description: `Remark updated for Order #${id.slice(0, 8)}`, 
                    userId: currentUser?.id, 
                    userName: currentUser?.name, 
                    metadata: { 
                        orderId: id, 
                        oldRemark: existingOrder.remark || '',
                        newRemark: updates.remark 
                    } 
                });
                loggedSpecific = true;
            }

            if (updates.shipping?.trackingNumber !== undefined && existingOrder && updates.shipping.trackingNumber !== (existingOrder.shipping?.trackingNumber || '')) {
                dispatchActivity({ 
                    action: 'order_updated', 
                    description: `Tracking ID updated for Order #${id.slice(0, 8)}`, 
                    userId: currentUser?.id, 
                    userName: currentUser?.name, 
                    metadata: { 
                        orderId: id, 
                        oldTracking: existingOrder.shipping?.trackingNumber || '',
                        newTracking: updates.shipping.trackingNumber 
                    } 
                });
                loggedSpecific = true;
            }

            setSalesUpdatedAt(Date.now());
            if (!loggedSpecific) {
                dispatchActivity({ action: 'order_status', description: `Order #${id.slice(0, 8)} updated`, userId: currentUser?.id, userName: currentUser?.name, metadata: { orderId: id } });
            }

            // Stock-out records follow the shipping status in updateOrderStatus (step 2b).
            return true;
        } catch (error: any) {
            console.error('Error updating order:', error);
            // The optimistic copy above must not keep a reason that wasn't
            // saved (a retry would then look unchanged and skip the write).
            if (updates.returnReason !== undefined) {
                setSales(prev => prev.map(s => s.id === id ? { ...s, returnReason: existingOrder?.returnReason } : s));
            }
            alert(tNow('ui.store.order.updateFailed', { error: error.message }));
            setSalesUpdatedAt(Date.now());
            return false;
        }
    };

    const updateOrders = async (ids: string[], updates: Partial<Sale>): Promise<void> => {
        if (currentUser?.roleId === 'salesman' && salesmanBooksMoney(updates) && await paymentClaimsReady()) {
            alert(SALESMAN_NO_BOOKING_MESSAGE());
            return;
        }
        try {
            // Fetch missing orders from DB for accurate transaction logging
            const missingIds = ids.filter(id => !sales.find(s => s.id === id));
            if (missingIds.length > 0) {
                const { data: dbOrders } = await supabase.from('sales').select('*, items:sale_items(id, sale_id, product_id, name, price, quantity)').in('id', missingIds);
                if (dbOrders && dbOrders.length > 0) {
                    const mappedOrders = dbOrders.map(mapSaleEntity);
                    setSales(prev => [...prev, ...mappedOrders] as any);
                    
                    // Small delay to let React state update locally? 
                    // No, setSales is async. Let's just pass the fetched DB order context to updateOrder.
                    // Actually, updateOrder pulls from `sales` from the closure.
                    // This is a common React ref issue. `sales` is stale.
                }
            }

            const promises = ids.map(async id => {
                let currentOrder = sales.find(s => s.id === id);
                
                // fallback to fetch it individually if not in stale cache
                if (!currentOrder) {
                    const { data } = await supabase.from('sales').select('*, items:sale_items(id, sale_id, product_id, name, price, quantity)').eq('id', id).single();
                    if (data) {
                        currentOrder = mapSaleEntity(data);
                        // Temp inject into sales array reference for `updateOrder` closure trick
                        sales.push(currentOrder as any);
                    }
                }

                if (!currentOrder) return Promise.resolve();

                const mergedUpdates = { ...updates };
                // Handle deep merge for shipping if needed
                if (updates.shipping && currentOrder && currentOrder.shipping) {
                    mergedUpdates.shipping = { ...currentOrder.shipping, ...updates.shipping };
                }
                return updateOrder(id, mergedUpdates);
            });
            await Promise.all(promises);
            setSalesUpdatedAt(Date.now());
        } catch (error) {
            console.error('Error batch updating orders:', error);
            throw error;
        }
    };

    // Deletes orders in ONE database transaction per batch
    // (delete_retail_orders): each order is archived to deleted_orders /
    // deleted_sale_items, a Shipped/Delivered/Returned order's stock comes
    // back (with its FIFO items and the newest stock-out generation), and the
    // order's income rows — the sales income AND its deposits — are removed
    // with their Draft journal entries (a Posted entry stays, with a notice),
    // so deleting a paid order no longer leaves revenue on the books.
    const deleteOrders = async (ids: string[]): Promise<void> => {
        try {
            // Batched to keep each call's payload reasonable.
            const BATCH_SIZE = 200;
            const notices: string[] = [];
            for (let i = 0; i < ids.length; i += BATCH_SIZE) {
                const batch = ids.slice(i, i + BATCH_SIZE);
                const { data, error } = await rpcWithSession('delete_retail_orders', { p_ids: batch, p_fields: { today: getLocalYYYYMMDD() } });
                if (error) throw new Error(orderPaymentRpcMessage(error));
                const res = (data || {}) as { deleted?: string[]; stock?: Record<string, number>; transactions_removed?: string[]; notices?: string[] };
                applyStockMap(res.stock);
                const removed = res.transactions_removed || [];
                if (removed.length > 0) {
                    setTransactions(prev => prev.filter(t => !removed.includes(t.id)));
                }
                notices.push(...(res.notices || []));
            }
            if (notices.length > 0) {
                alert(Array.from(new Set(notices)).join('\n'));
            }

            // Trigger UI Updates
            setProductsUpdatedAt(Date.now());
            setSalesUpdatedAt(Date.now());
            dispatchActivity({ action: 'order_deleted', description: `${ids.length} order(s) deleted`, userId: currentUser?.id, userName: currentUser?.name, metadata: { count: ids.length } });
        } catch (error) {
            console.error('Error deleting orders:', error);
            throw error;
        }
    };

    const restoreOrders = async (ids: string[]): Promise<void> => {
        try {
            // Read in chunks of 200 ids (a bigger .in() list blows request-URL
            // length limits) and page each chunk (fetchAll) so a large restore
            // can't silently lose orders or items past the ~1000-row cap —
            // these rows drive both the re-insert and the stock adjustments.
            const CHUNK = 200;
            const orderChunks = [];
            const itemChunks = [];
            for (let i = 0; i < ids.length; i += CHUNK) {
                const idChunk = ids.slice(i, i + CHUNK);
                orderChunks.push(await fetchAll((from, to) => supabase
                    .from('deleted_orders').select('*').in('id', idChunk)
                    .order('id', { ascending: true })
                    .range(from, to), 1000, { label: 'StoreContext.restoreOrders orders' }));
                itemChunks.push(await fetchAll((from, to) => supabase
                    .from('deleted_sale_items').select('*').in('sale_id', idChunk)
                    .order('id', { ascending: true })
                    .range(from, to), 1000, { label: 'StoreContext.restoreOrders items' }));
            }
            const ordersToRestore = orderChunks.flat();
            const allItemsToRestore = itemChunks.flat();

            // Orders whose goods were out of stock when deleted come back as
            // Pending and are then moved to their status by
            // set_order_shipping_status, which takes the stock and the FIFO
            // layers and logs the stock-out in the database. Refused up front
            // on a store without it.
            const heldStatus = new Map<string, string>();
            for (const o of ordersToRestore) {
                const st = o.shipping_status || 'Pending';
                if (holdsOrderStock(st)) heldStatus.set(o.id, st);
            }
            if (heldStatus.size > 0 && !(await orderFunctionsReady())) {
                throw new Error(ORDER_FUNCTIONS_MISSING_MESSAGE());
            }

            // Remove deleted_at before inserting back to sales
            // return_reason: only sent when the order had one (the archive can
            // have the column before this store's sales table does).
            const salesToInsert = ordersToRestore.map(({ deleted_at, return_reason, ...rest }) => {
                void deleted_at; // not a sales column
                const row = return_reason ? { ...rest, return_reason } : rest;
                return heldStatus.has(rest.id) ? { ...row, shipping_status: 'Pending' } : row;
            });

            if (salesToInsert.length > 0) {
                const { error: insOrdErr } = await supabase.from('sales').insert(salesToInsert);
                if (insOrdErr) throw insOrdErr;
            }

            if (allItemsToRestore.length > 0) {
                const { error: insItemErr } = await supabase.from('sale_items').insert(allItemsToRestore);
                if (insItemErr) throw insItemErr;
            }

            const notShipped: string[] = [];
            for (const [orderId, status] of heldStatus) {
                const { data, error } = await rpcWithSession('set_order_shipping_status', {
                    p_order_id: orderId,
                    p_expected_status: 'Pending',
                    p_new_status: status,
                    p_fields: {
                        movement_date: getLocalYYYYMMDD(),
                        created_by: currentUser?.id || 'unknown',
                        added_by: currentUser?.name || 'System',
                    },
                });
                if (error) {
                    console.error('Restored order could not be moved back to its status:', orderId, error);
                    notShipped.push(`#${orderId.slice(0, 8)} (${status}): ${orderRpcMessage(error)}`);
                    continue;
                }
                applyStockMap((data as { stock?: Record<string, number> } | null)?.stock);
            }

            // Delete from deleted tables
            const BATCH_SIZE = 500;
            for (let i = 0; i < ids.length; i += BATCH_SIZE) {
                const batch = ids.slice(i, i + BATCH_SIZE);
                await supabase.from('deleted_sale_items').delete().in('sale_id', batch);
                await supabase.from('deleted_orders').delete().in('id', batch);
            }

            setProductsUpdatedAt(Date.now());
            setSalesUpdatedAt(Date.now());
            dispatchActivity({ action: 'order_restored', description: `${ids.length} order(s) restored`, userId: currentUser?.id, userName: currentUser?.name, metadata: { count: ids.length } });
            if (notShipped.length > 0) {
                throw new Error(tNow('ui.store.order.restoredStillPending', { orders: notShipped.join('; ') }));
            }
        } catch (error) {
            console.error('Error restoring orders:', error);
            throw error;
        }
    };

    const reorderRows = (activeIds: string[], overId: string, leadId: string) => {
        setSales((prev) => {
            const moveSet = new Set(activeIds);

            // If target is part of selection, do nothing
            if (moveSet.has(overId)) return prev;

            const itemsToMove: Sale[] = [];
            const remainingItems: Sale[] = [];

            // Get indices from original list to determine direction
            const oldIndex = prev.findIndex(s => s.id === leadId);
            const newIndex = prev.findIndex(s => s.id === overId);

            // Separate items (maintaining relative order)
            prev.forEach(item => {
                if (moveSet.has(item.id)) {
                    itemsToMove.push(item);
                } else {
                    remainingItems.push(item);
                }
            });

            // Find insert position
            let insertIndex = remainingItems.findIndex(s => s.id === overId);

            if (insertIndex === -1) return prev;

            // If dragging down, insert after the target
            if (oldIndex !== -1 && newIndex !== -1 && oldIndex < newIndex) {
                insertIndex++;
            }

            // Insert items
            remainingItems.splice(insertIndex, 0, ...itemsToMove);

            // Update Config (whole-array 'set': a manual reorder IS a statement
            // about the whole order; scoped to this one key)
            const newOrderIds = remainingItems.map(s => s.id);
            updateConfigOps({ salesOrder: { op: 'set', value: newOrderIds } }).catch(e =>
                console.error('Failed to persist sales order position:', e));

            return remainingItems;
        });
    };

    // Products come in with stock 0: stock only enters through Add Stock
    // (add_product_stock), which writes the FIFO layers with it.
    const importProducts = async (newProducts: Omit<Product, 'id'>[]) => {
        // 1. Insert into Supabase
        const rows = newProducts.map(p => ({ ...p, stock: 0 }));
        const { data, error } = await supabase.from('products').insert(rows).select();

        if (error) {
            console.error('Error importing products:', error);
            throw new Error(tNow('ui.store.product.importFailed', { error: error.message }));
        }

        if (data) {
            // 2. Update Local State
            setProducts(prev => [...prev, ...data]);
            setProductsUpdatedAt(Date.now());
        }
    };

    const convertExcelDate = (serial: any) => {
        if (!serial) return null;
        try {
            // If it's a number (Excel serial date), convert it
            if (typeof serial === 'number') {
                const utc_days = Math.floor(serial - 25569);
                const utc_value = utc_days * 86400;
                const date_info = new Date(utc_value * 1000);
                return new Date(date_info.getFullYear(), date_info.getMonth(), date_info.getDate()).toISOString();
            }
            // If it's already a string, try to use it
            const parsed = new Date(serial);
            if (isNaN(parsed.getTime())) return null; // Invalid date
            return parsed.toISOString();
        } catch (e) {
            console.warn("Date parse error for value:", serial, e);
            return null;
        }
    };

    const parseProductsString = (productsStr: string): any[] => {
        if (!productsStr) return [];
        // Split by comma
        return productsStr.split(',').map(itemStr => {
            const trimmed = itemStr.trim();
            // Try to match "Item Name xQuantity" or "Item Name (xQuantity)"
            // Regex explanations:
            // (.*?) - Capture name (lazy)
            // [\s\(]* - Optional space or opening parenthesis
            // [xX*] - The multiplier char
            // (\d+) - Capture quantity digits
            // [\)]* - Optional closing parenthesis
            // $ - End of string
            const match = trimmed.match(/^(.*?)[\s\(]*[xX*](\d+)[\)]*$/);

            if (match) {
                return {
                    name: match[1].trim(),
                    quantity: parseInt(match[2], 10),
                    price: 0 // Price is unknown from simple string import
                };
            } else {
                return {
                    name: trimmed,
                    quantity: 1,
                    price: 0
                };
            }
        }).filter(item => item.name);
    };

    const parseNumber = (value: any): number => {
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
            // Remove currency symbols, commas, spaces
            const cleaned = value.replace(/[^0-9.-]/g, '');
            const parsed = parseFloat(cleaned);
            return isNaN(parsed) ? 0 : parsed;
        }
        return 0;
    };

    const importOrders = async (importedOrders: any[]) => {
        // Prepare arrays for bulk insert
        const salesToInsert: any[] = [];
        const saleItemsToInsert: any[] = [];
        const localSalesMap: Record<string, any[]> = {}; // Map saleId -> items
        const processedSaleIds = new Set<string>(); // Keep track of processed IDs

        importedOrders.forEach(order => {
            // Skip header row if it somehow got included (check if 'Total' is 'Total' string)
            if (order['Total'] === 'Total' || order['Received'] === 'Received') return;

            const id = order['Order ID'] || Date.now().toString() + Math.random().toString(36).substring(2);
            const productsStr = order['Products'] || order['Items'] || '';
            const items = parseProductsString(productsStr);

            const total = parseNumber(order['Total'] || order['Total Amount']);
            // Determine amount received
            let amountReceived = 0;
            if (order['Received'] !== undefined) {
                amountReceived = parseNumber(order['Received']);
            } else if (order['Pay Status'] === 'Paid' || order['Pay Status'] === 'Settled' || order['Payment Status'] === 'Paid') {
                amountReceived = total;
            }

            // Prepare Sale Record (only once per ID in this batch)
            if (!processedSaleIds.has(id)) {
                processedSaleIds.add(id);

                salesToInsert.push({
                    id: id,
                    date: convertExcelDate(order['Date']) || new Date().toISOString(),
                    customer_snapshot: {
                        name: order['Customer'] || 'Unknown',
                        phone: order['Phone'] || '',
                        address: order['Address'] || '',
                        city: order['City / Province'] || '',
                        page: order['Page Name'] || '',
                        platform: order['Platform'] || 'Facebook'
                    },
                    total: total,
                    payment_method: order['Pay By'] || order['Payment Method'] || 'Cash',
                    payment_status: order['Pay Status'] || order['Payment Status'] || 'Unpaid',
                    order_status: 'Closed',
                    salesman: order['Salesman'] || '',
                    customer_care: order['Customer Care'] || '',
                    amount_received: amountReceived,
                    settle_date: convertExcelDate(order['Settled/Paid Date']) || ((order['Pay Status'] === 'Paid' || order['Pay Status'] === 'Settled') ? new Date().toISOString() : null),
                    remark: order['Remark'] || order['Remarks'] || (items.length === 0 ? 'Imported Order' : ''),
                    type: 'POS',
                    shipping_company: order['Shipping Co'] || order['Shipping Company'] || '',
                    tracking_number: order['Tracking ID'] || order['Tracking Number'] || '',
                    shipping_status: order['Ship Status'] || order['Shipping Status'] || 'Pending',
                });
            }

            // Prepare Sale Items Records
            items.forEach(item => {
                const itemId = Date.now().toString() + Math.random().toString(36).substring(2);
                saleItemsToInsert.push({
                    id: itemId,
                    sale_id: id,
                    name: item.name,
                    price: item.price,
                    quantity: item.quantity,
                    // Product ID is unknown, maybe link if name matches? For now leave null or dummy
                    product_id: null
                });

                // For local state
                if (!localSalesMap[id]) localSalesMap[id] = [];
                localSalesMap[id].push({ ...item, id: itemId });
            });
        });

        // 1. Upsert Sales
        const { data: insertedSales, error: salesError } = await supabase.from('sales').upsert(salesToInsert).select();

        if (salesError) {
            console.error('Error importing orders:', salesError);
            throw new Error(tNow('ui.store.order.importFailed', { error: salesError.message }));
        }

        // 2. Insert Sale Items (if any)
        if (saleItemsToInsert.length > 0) {
            // Clear existing items for these sales to prevent duplicates on re-import
            const saleIdsToClear = salesToInsert.map(s => s.id);
            await supabase.from('sale_items').delete().in('sale_id', saleIdsToClear);

            const { error: itemsError } = await supabase.from('sale_items').insert(saleItemsToInsert);
            if (itemsError) {
                console.error('Error importing sale items:', itemsError);
                // Note: Sales were already upserted.
                throw new Error(tNow('ui.store.order.importItemsFailed', { error: itemsError.message }));
            }
        }

        // 3. Update Local State
        if (insertedSales) {
            const newSales: Sale[] = insertedSales.map(s => ({
                id: s.id,
                total: Number(s.total),
                discount: 0,
                date: s.date,
                paymentMethod: s.payment_method as any,
                type: s.type as any,
                salesman: s.salesman,
                customerCare: s.customer_care,
                remark: s.remark,
                amountReceived: Number(s.amount_received),
                settleDate: s.settle_date,
                paymentStatus: s.payment_status as any,
                orderStatus: s.order_status as any,
                customer: s.customer_snapshot,
                items: localSalesMap[s.id] || [],
                shipping: {
                    company: s.shipping_company || '',
                    trackingNumber: s.tracking_number || '',
                    status: s.shipping_status as any || 'Pending',
                    cost: s.shipping_cost || 0
                }
            }));
            setSales(prev => [...newSales, ...prev]);
            setSalesUpdatedAt(Date.now());
        }
    };

    const bulkRestockOrders = async (requestedIds: string[]): Promise<number> => {
        try {
            // Only orders that are Returned right now: their goods are counted out
            // and are coming back. Anything else (a list or selection that is out of
            // date, an order already restocked, one never shipped) would add stock
            // that never left. The database checks that under a lock and does the
            // stock, inventory items, return records, stock-in movements and the
            // ReStock status in one transaction, so a double click or a second
            // device restocks an order once, and a failure restocks nothing.
            const now = new Date().toISOString();
            // The payment side below needs the payment functions; refuse
            // before any stock moves.
            if (!(await paymentFunctionsReady())) {
                throw new Error(ORDER_PAYMENT_FUNCTIONS_MISSING_MESSAGE());
            }
            const { data, error } = await rpcWithSession('restock_returned_orders', {
                p_ids: requestedIds,
                p_fields: orderStockFields(now),
            });
            if (error) throw new Error(orderRpcMessage(error));
            const res = (data || {}) as { restocked?: string[]; restocks?: RestockRow[]; stock?: Record<string, number> };
            const orderIds = res.restocked || [];
            if (orderIds.length === 0) return 0;

            addRestockRows(res.restocks);
            applyStockMap(res.stock);

            // The payment side (income cleanup, payment Cancel / PdFee kept).
            await applyRestockPaymentSide(orderIds, now);

            // Trigger single refresh event for UI listeners
            setProductsUpdatedAt(Date.now());
            setSalesUpdatedAt(Date.now());
            return orderIds.length;
        } catch (error) {
            console.error('Error bulk restocking orders:', error);
            setSalesUpdatedAt(Date.now());
            throw error;
        }
    };

    // ---- Backup / Restore (audit APP-3) ----
    //
    // The old Backup exported the IN-MEMORY state: 50 orders, app-shaped
    // camelCase objects, no transactions/journals — and Restore upserted those
    // app-shaped objects straight into PostgREST, which rejected the non-column
    // keys, so restore always failed. Now Backup exports the REAL tables, as
    // raw rows (snake_case, exactly as PostgREST serves them), paged past the
    // ~1000-row cap, with a manifest; Restore inserts those rows back — but
    // ONLY into an empty store. Restoring over live data is refused outright:
    // mixing two stores' records half-way is far worse than asking for help.
    //
    // The table list and its order: BACKUP_TABLES in src/utils/backupRestore.ts.
    const BACKUP_FORMAT = 'romdoul-backup';
    // v3: chart_of_accounts included — journal_entry_lines.account_id points
    // at it, and every database seeds it with different random UUIDs, so
    // restore must remap by account_code (see src/utils/backupRestore.ts).
    const BACKUP_FORMAT_VERSION = 3;
    // users: explicit columns — pin and session_tokens are revoked from the
    // anon role (secure_pin_check.sql), so `*` would fail, and credentials
    // do not belong in a backup file anyway.
    const BACKUP_SELECTS: Record<string, string> = {
        users: 'id, name, email, role_id, created_at, base_salary, daily_target, weekly_target, monthly_target'
    };
    // Tables that may already hold rows on a working store without making a
    // restore dishonest: skipped (with a notice) instead of refusing.
    const RESTORE_SKIP_IF_OCCUPIED = new Set(['telegram_notifications']);
    // Exported for reference but NEVER restored: users rows carry no pin
    // (users.pin is NOT NULL, and a restored user could not log in anyway) —
    // the target store keeps its own accounts.
    const RESTORE_EXPORT_ONLY = new Set(['users']);
    // Pre-seeded on every fresh store (full_schema.sql), so the emptiness
    // check does not apply; handled by the account_code remap instead.
    const RESTORE_REMAPPED = new Set(['chart_of_accounts']);

    const backupData = async () => {
        const tables: Record<string, unknown[]> = {};
        for (const table of BACKUP_TABLES) {
            tables[table] = await fetchAll((from, to) => supabase
                .from(table)
                .select(BACKUP_SELECTS[table] || '*')
                .order('id', { ascending: true })
                .range(from, to), 1000, { label: `backup ${table}`, maxRows: 500000 });
        }
        // The config blob straight from the database, not the possibly-stale
        // in-memory copy.
        const { data: cfgRow, error: cfgErr } = await supabase.from('app_config').select('data').eq('id', 1).single();
        if (cfgErr && cfgErr.code !== 'PGRST116') {
            throw new Error(tNow('ui.store.backup.readConfigFailed', { error: cfgErr.message }));
        }
        const appConfig = (cfgRow?.data && typeof cfgRow.data === 'object') ? cfgRow.data as Record<string, unknown> : null;

        const payload = {
            format: BACKUP_FORMAT,
            formatVersion: BACKUP_FORMAT_VERSION,
            manifest: {
                storeName: String(appConfig?.storeName || config.storeName || ''),
                date: new Date().toISOString(),
                appVersion: String(import.meta.env.VITE_APP_VERSION || 'dev'),
                rowCounts: Object.fromEntries(BACKUP_TABLES.map(t => [t, tables[t].length]))
            },
            appConfig,
            tables
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `backup-${new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString().split('T')[0]}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    // Throws on any refusal/failure — the Database settings page shows the
    // message as a toast. Only reloads on success.
    const restoreData = async (jsonData: any) => {
        if (!jsonData || jsonData.format !== BACKUP_FORMAT || !jsonData.tables || typeof jsonData.tables !== 'object') {
            throw new Error(tNow('ui.store.backup.notBackupFile'));
        }
        // A v2 file has no chart_of_accounts, but its journal_entry_lines carry
        // the SOURCE store's account UUIDs, which cannot exist here — the
        // restore would fail half-way. Refuse up front, honestly.
        const backupLines = jsonData.tables['journal_entry_lines'];
        const backupAccounts = jsonData.tables['chart_of_accounts'];
        if (Array.isArray(backupLines) && backupLines.length > 0 && (!Array.isArray(backupAccounts) || backupAccounts.length === 0)) {
            throw new Error(tNow('ui.store.backup.oldBackup'));
        }
        setIsLoading(true);
        try {
            // Refuse unless the restorable tables are empty — ALL of them, not
            // just the ones this backup happens to hold rows for: a young
            // store's backup must not land in a store that already has live
            // sales or journals in tables the file left empty.
            const occupied: string[] = [];
            const skipped: string[] = [];
            const toRestore: Array<{ table: string; rows: Record<string, unknown>[] }> = [];
            for (const table of BACKUP_TABLES) {
                if (RESTORE_EXPORT_ONLY.has(table) || RESTORE_REMAPPED.has(table)) continue;
                const rows = jsonData.tables[table];
                const hasRows = Array.isArray(rows) && rows.length > 0;
                const { count, error } = await supabase.from(table).select('id', { count: 'exact', head: true });
                if (error) throw new Error(tNow('ui.store.backup.checkTableFailed', { table, error: error.message }));
                if ((count || 0) > 0) {
                    if (RESTORE_SKIP_IF_OCCUPIED.has(table)) { if (hasRows) skipped.push(table); }
                    else occupied.push(tNow('ui.store.backup.rowsCount', { table, n: count ?? 0 }));
                } else if (hasRows) {
                    toRestore.push({ table, rows });
                }
            }
            if (occupied.length > 0) {
                throw new Error(tNow('ui.store.backup.occupied', { tables: occupied.join(', ') }));
            }

            // chart_of_accounts: the target is pre-seeded with its OWN random
            // UUIDs, so remap the backup's account ids by account_code and
            // insert only the accounts (custom ones) the target lacks.
            let accountIdMap: Record<string, string> = {};
            if (Array.isArray(backupAccounts) && backupAccounts.length > 0) {
                const targetAccounts = await fetchAll<{ id: string; account_code: string }>((from, to) => supabase
                    .from('chart_of_accounts')
                    .select('id, account_code')
                    .order('id', { ascending: true })
                    .range(from, to), 1000, { label: 'restore chart_of_accounts' });
                const { idMap, toInsert } = buildAccountIdMap(backupAccounts as BackupAccountRow[], targetAccounts);
                accountIdMap = idMap;
                if (toInsert.length > 0) {
                    const { error } = await supabase.from('chart_of_accounts').insert(toInsert);
                    if (error) throw new Error(tNow('ui.store.backup.accountsFailed', { error: error.message }));
                }
            }

            // Insert, parents before children (BACKUP_TABLES order), in chunks.
            // A backup from a store that ran a later column migration can carry
            // columns this database does not have: strip exactly the column the
            // error names and retry (same pattern as insertJournalLines).
            const CHUNK = 500;
            for (const { table, rows } of toRestore) {
                let tableRows = table === 'journal_entry_lines' ? remapAccountIds(rows, accountIdMap) : rows;
                for (let i = 0; i < tableRows.length; i += CHUNK) {
                    let attempts = 0;
                    for (;;) {
                        const { error } = await supabase.from(table).insert(tableRows.slice(i, i + CHUNK));
                        if (!error) break;
                        const missing = missingColumnFromError(error.message);
                        if (missing && attempts++ < 8) {
                            console.warn(`Restore: "${table}" has no "${missing}" column here — restoring without it.`);
                            tableRows = stripColumn(tableRows, missing);
                            continue;
                        }
                        throw new Error(tNow('ui.store.backup.writeFailed', { table, error: error.message }));
                    }
                }
            }

            // Settings blob last, over the fresh store's default row.
            // telegramConfigs is stripped: telegram groups live in their own
            // table (restored or kept above), and a legacy blob copy would
            // carry stale bot tokens.
            if (jsonData.appConfig && typeof jsonData.appConfig === 'object') {
                const { telegramConfigs: _staleBlobCopy, ...restoredConfig } = jsonData.appConfig as Record<string, unknown>;
                void _staleBlobCopy;
                // SEC-1: a store that ran add_session_guards.sql revoked direct
                // app_config writes, so the blob goes through update_app_config
                // as per-key 'set' ops with the restoring admin's session (the
                // roles key is admin-only, which a restore should be anyway).
                // The direct upsert survives ONLY behind the missing-RPC probe
                // (a store that never ran add_config_functions.sql).
                const restoreOps = Object.fromEntries(Object.entries(restoredConfig).map(([k, v]) => [k, { op: 'set', value: v }]));
                if (Object.keys(restoreOps).length > 0) {
                    const { error: rpcError } = await rpcWithSession('update_app_config', { p_ops: restoreOps });
                    if (rpcError) {
                        if (!isRpcMissingError(rpcError)) {
                            throw new Error(tNow('ui.store.backup.settingsFailed', { error: rpcError.message }));
                        }
                        const { error } = await supabase.from('app_config').upsert({ id: 1, data: restoredConfig });
                        if (error) throw new Error(tNow('ui.store.backup.settingsFailed', { error: error.message }));
                    }
                }
            }

            const skippedNote = skipped.length > 0
                ? tNow('ui.store.backup.skippedNote', { tables: skipped.join(tNow('ui.store.backup.and')) })
                : '';
            const backupProducts = jsonData.tables['products'];
            const noLayersNote = !Array.isArray(jsonData.tables['inventory_items'])
                && Array.isArray(backupProducts) && backupProducts.some((p: { stock?: unknown }) => Number(p?.stock) > 0)
                ? tNow('ui.store.backup.noLayersNote')
                : '';
            alert(tNow('ui.store.backup.completed', { skipped: skippedNote, noLayers: noLayersNote }));
            window.location.reload();
        } finally {
            setIsLoading(false);
        }
    };

    // User & Role Management
    //
    // SEC-3 guards: having "Manage Users" is not the same as being an admin.
    // Without these, anyone with manage_users (historically the Store Manager
    // default) could set their own role to Administrator, or reset the real
    // admin's password and log in as them. Client-side defence-in-depth only —
    // honest server-side enforcement needs per-caller identity, i.e. Supabase
    // Auth + RLS (the separate SEC-1 project): the app writes the users table
    // directly with the shared anon key, so a SQL guard function could not
    // know who is asking.
    const assertCanTouchUser = (targetId: string | null, updates: Partial<User>, action: 'save' | 'delete' = 'save') => {
        if (currentUser?.roleId === 'admin') return;
        const permsOf = (roleId?: string): Permission[] =>
            roleId === 'admin' ? ALL_PERMISSIONS : (config.roles || []).find(r => r.id === roleId)?.permissions || [];
        const ownPerms = permsOf(currentUser?.roleId);
        const target = targetId ? users.find(u => u.id === targetId) : null;
        if (target?.roleId === 'admin') {
            if (action === 'delete') {
                throw new Error(tNow('ui.store.users.onlyAdminDelete'));
            }
            // Identity and credentials of an admin account are admin-only.
            // Payroll/target-only updates stay allowed: setting the owner's
            // base salary or sales targets (Payroll, Staff Performance) is a
            // manage_payroll flow, not an escalation.
            if (['name', 'email', 'pin', 'roleId'].some(k => (updates as Record<string, unknown>)[k] !== undefined)) {
                throw new Error(tNow('ui.store.users.onlyAdminEdit'));
            }
        }
        if (updates.roleId === 'admin' && target?.roleId !== 'admin') {
            throw new Error(tNow('ui.store.users.onlyAdminAssign'));
        }
        // SEC-3 (review): "cannot grant permissions your own role lacks" must
        // also hold for role ASSIGNMENT, not just the role editor — otherwise
        // a manage_users non-admin assigns an existing richer role (one an
        // admin built) to a puppet account whose PIN they set, and logs in as
        // it. Same cap for changing the PIN of an already-richer account.
        if (updates.roleId !== undefined && updates.roleId !== target?.roleId) {
            const beyond = permsOf(updates.roleId).filter(p => !ownPerms.includes(p));
            if (beyond.length > 0) {
                throw new Error(tNow('ui.store.users.roleBeyond', { perms: beyond.join(', ') }));
            }
        }
        if (updates.pin !== undefined && target && target.id !== currentUser?.id) {
            const beyond = permsOf(target.roleId).filter(p => !ownPerms.includes(p));
            if (beyond.length > 0) {
                throw new Error(tNow('ui.store.users.pinBeyond'));
            }
        }
        // Parity with save_user's generic outranks rule (SEC-1 review): the
        // identity, credentials and role of an account whose CURRENT role
        // outranks the caller's are admin-only — checking only the new role
        // (above) would allow demote-then-re-PIN, a two-step takeover.
        // Payroll/target-only updates stay out of this list on purpose.
        if (target && target.id !== currentUser?.id && target.roleId !== 'admin'
            && (action === 'delete' || ['name', 'email', 'pin', 'roleId'].some(k => (updates as Record<string, unknown>)[k] !== undefined))) {
            const beyond = permsOf(target.roleId).filter(p => !ownPerms.includes(p));
            if (beyond.length > 0) {
                throw new Error(action === 'delete'
                    ? tNow('ui.store.users.deleteBeyond')
                    : tNow('ui.store.users.editBeyond'));
            }
        }
    };

    // SEC-1: users writes go through the guarded functions of
    // migrations/add_session_guards.sql (which re-enforce every SEC-3 rule
    // below IN the database, against the verified session), because direct
    // INSERT/UPDATE/DELETE on users is revoked once that migration runs.
    // The direct writes remain ONLY as the fallback for a store that has
    // not run it yet (the established probe: the RPC reports itself
    // missing). The client-side assertCanTouchUser checks stay as
    // defence-in-depth and for instant plain-language feedback.
    const isUsersRpcMissing = (error: { code?: string; message: string } | null): boolean =>
        !!error && isRpcMissingError(error);

    const addUser = async (userData: Omit<User, 'id'>) => {
        assertCanTouchUser(null, userData);
        const newUser: User = { ...userData, id: Date.now().toString() + Math.random().toString(36).substring(2) };
        const row = {
            id: newUser.id,
            name: newUser.name,
            email: newUser.email,
            role_id: newUser.roleId,
            pin: newUser.pin,
            base_salary: newUser.baseSalary || 0,
            daily_target: newUser.dailyTarget || 0,
            weekly_target: newUser.weeklyTarget || 0,
            monthly_target: newUser.monthlyTarget || 0
        };

        const { error: rpcError } = await rpcWithSession('save_user', { p_user: row });
        if (rpcError) {
            if (!isUsersRpcMissing(rpcError)) {
                console.error('Failed to add user to database:', rpcError);
                throw new Error(tNow('ui.store.users.addFailed', { error: rpcError.message }));
            }
            // Store not migrated yet (add_session_guards.sql): legacy direct
            // insert. No .select(): it would request RETURNING * — and once
            // secure_pin_check.sql revokes read access on the pin column, the
            // whole INSERT would be rejected. Nothing needs the returned row.
            const { error } = await supabase.from('users').insert(row);
            if (error) {
                console.error('Failed to add user to database:', error);
                throw new Error(tNow('ui.store.users.addFailed', { error: error.message }));
            }
        }

        setUsers(prev => [...prev, { ...newUser, pin: undefined }]);
    };

    const updateUser = async (id: string, updates: Partial<User>) => {
        assertCanTouchUser(id, updates);
        // Nobody — admin included — changes their own role: promoting yourself
        // is the SEC-3 attack, and an admin demoting themselves could leave
        // the store with no admin at all. Another admin does it instead.
        const targetNow = users.find(u => u.id === id);
        if (id === currentUser?.id && updates.roleId && updates.roleId !== (targetNow?.roleId ?? currentUser.roleId)) {
            throw new Error(tNow('ui.store.users.ownRole'));
        }
        const dbUpdates: any = {};
        if (updates.name) dbUpdates.name = updates.name;
        if (updates.email) dbUpdates.email = updates.email;
        if (updates.roleId) dbUpdates.role_id = updates.roleId;
        if (updates.pin !== undefined) dbUpdates.pin = updates.pin; // allow empty pin
        if (updates.baseSalary !== undefined) dbUpdates.base_salary = updates.baseSalary;
        if (updates.dailyTarget !== undefined) dbUpdates.daily_target = updates.dailyTarget;
        if (updates.weeklyTarget !== undefined) dbUpdates.weekly_target = updates.weeklyTarget;
        if (updates.monthlyTarget !== undefined) dbUpdates.monthly_target = updates.monthlyTarget;

        // Route to the narrowest guarded function that covers the change:
        // payroll/target-only edits (Payroll, Staff Performance) go through
        // update_user_work_fields (manage_payroll), a PIN-only change through
        // set_user_pin, everything else through save_user (manage_users).
        const keys = Object.keys(dbUpdates);
        const workFieldKeys = ['base_salary', 'daily_target', 'weekly_target', 'monthly_target'];
        let rpcError: { code?: string; message: string } | null;
        if (keys.length > 0 && keys.every(k => workFieldKeys.includes(k))) {
            ({ error: rpcError } = await rpcWithSession('update_user_work_fields', { p_id: id, p_fields: dbUpdates }));
        } else if (keys.length === 1 && keys[0] === 'pin') {
            ({ error: rpcError } = await rpcWithSession('set_user_pin', { p_id: id, p_pin: dbUpdates.pin }));
        } else {
            ({ error: rpcError } = await rpcWithSession('save_user', { p_user: { id, ...dbUpdates } }));
        }
        if (rpcError) {
            if (!isUsersRpcMissing(rpcError)) {
                console.error('Failed to update user:', rpcError);
                throw new Error(tNow('ui.store.users.updateFailed', { error: rpcError.message }));
            }
            // Store not migrated yet: legacy direct update.
            const { error } = await supabase.from('users').update(dbUpdates).eq('id', id);
            if (error) {
                console.error('Failed to update user:', error);
                throw new Error(tNow('ui.store.users.updateFailed', { error: error.message }));
            }
        }

        setUsers(prev => prev.map(u => u.id === id ? { ...u, ...updates } : u));
    };

    const deleteUser = async (id: string) => {
        assertCanTouchUser(id, {}, 'delete');
        const { error: rpcError } = await rpcWithSession('delete_user', { p_id: id });
        if (rpcError) {
            if (!isUsersRpcMissing(rpcError)) {
                console.error('Failed to delete user:', rpcError);
                throw new Error(tNow('ui.store.users.deleteFailed', { error: rpcError.message }));
            }
            // Store not migrated yet: legacy direct delete.
            const { error } = await supabase.from('users').delete().eq('id', id);
            if (error) {
                console.error('Failed to delete user:', error);
                throw new Error(tNow('ui.store.users.deleteFailed', { error: error.message }));
            }
        }

        setUsers(prev => prev.filter(u => u.id !== id));
    };

    // Purchasing module defaults — one object inside the shared config blob.
    const purchaseSettings = config.purchaseSettings || {};
    const updatePurchaseSettings = async (settings: PurchaseSettings) => {
        // The settings form submits the whole object: 'set' on this ONE key
        // (last write wins for the purchase settings, acceptable).
        await updateConfigOps({ purchaseSettings: { op: 'set', value: settings } });
    };

    // Wholesale module defaults — same pattern.
    const wholesaleSettings = config.wholesaleSettings || {};
    const updateWholesaleSettings = async (settings: WholesaleSettings) => {
        await updateConfigOps({ wholesaleSettings: { op: 'set', value: settings } });
    };

    // Sales Setup › Defaults. One field per save: merge sets it, unsetKeys
    // clears it, so two people editing different fields never collide.
    const salesSettings: SalesSettings = useMemo(() => config.salesSettings || {}, [config.salesSettings]);
    useEffect(() => { retailDepositDefaults = salesSettings; }, [salesSettings]);
    const updateSalesSetting = async (key: keyof SalesSettings, value: string | boolean) => {
        await updateConfigOps({ salesSettings: value ? { op: 'merge', value: { [key]: value } } : { op: 'unsetKeys', keys: [key] } });
    };

    // Roles live in one array keyed by id: add/update/delete are item-level
    // operations, so editing role A here never reverts role B saved elsewhere.
    const addRole = async (roleData: Omit<Role, 'id'>) => {
        const newRole: Role = { ...roleData, id: Date.now().toString() };
        await updateConfigOps({ roles: { op: 'append', items: [newRole], idKey: 'id' } });
        // Hand the caller the new role so the UI can select it right away.
        return newRole;
    };

    const updateRole = async (id: string, updates: Partial<Role>) => {
        // The built-in Admin role is always full-access (hasPermission hardcodes it), so
        // its permission list is display-only. Keep it truthful rather than let someone
        // save a half-checked Admin role that still behaves as full access.
        if (id === 'admin' && updates.permissions) {
            updates = { ...updates, permissions: ALL_PERMISSIONS };
        }
        // Self-lockout guard: removing "Manage Users" from your own role would take away
        // access to this very page, with no way back short of editing the database.
        if (
            updates.permissions &&
            currentUser?.roleId === id &&
            currentUser?.roleId !== 'admin' &&
            !updates.permissions.includes('manage_users')
        ) {
            throw new Error(tNow('ui.store.roles.removeManageUsers'));
        }
        // Builder (APP-2): `current` — the base the update is spread onto —
        // and the SEC-3 guards below resolve against the re-read config when
        // the boot load had failed, never against the factory-default roles,
        // so a default-derived item can no longer replace a customized role.
        await updateConfigOps(cfg => {
            // SEC-3: a non-admin may not escalate through the role editor —
            // neither by widening their OWN role, nor by granting any role a
            // permission their own role does not hold (grant it to a spare role,
            // switch to it, and the lack of a self-role-change guard elsewhere
            // would not even be needed). Removing permissions stays allowed.
            if (updates.permissions && currentUser && currentUser.roleId !== 'admin') {
                const targetRole = (cfg.roles || []).find(r => r.id === id);
                const added = updates.permissions.filter(p => !(targetRole?.permissions || []).includes(p));
                if (added.length > 0) {
                    if (id === currentUser.roleId) {
                        throw new Error(tNow('ui.store.roles.addOwn'));
                    }
                    const ownPerms = (cfg.roles || []).find(r => r.id === currentUser.roleId)?.permissions || [];
                    const beyondOwn = added.filter(p => !ownPerms.includes(p));
                    if (beyondOwn.length > 0) {
                        throw new Error(tNow('ui.store.roles.grantBeyond', { perms: beyondOwn.join(', ') }));
                    }
                }
            }
            const current = (cfg.roles || []).find(r => r.id === id);
            if (!current) throw new Error(tNow('ui.store.roles.gone'));
            return { roles: { op: 'updateItems', items: [{ ...current, ...updates }], idKey: 'id' } };
        });
    };

    const deleteRole = async (id: string) => {
        if (id === 'admin') {
            throw new Error(tNow('ui.store.roles.adminProtected'));
        }
        if (users.some(u => u.roleId === id)) {
            throw new Error(tNow('ui.store.roles.stillAssigned'));
        }
        if (currentUser?.roleId === id) {
            throw new Error(tNow('ui.store.roles.signedIn'));
        }
        await updateConfigOps({ roles: { op: 'removeItems', values: [id], idKey: 'id' } });
    };

    const updateStoreAddress = async (address: string) => {
        await updateConfigOps({ storeAddress: { op: 'set', value: address } });
    };

    const updateKhrExchangeRate = async (rate: number) => {
        await updateConfigOps({
            khrExchangeRate: { op: 'set', value: rate },
            khrExchangeRateUpdatedAt: { op: 'set', value: new Date().toISOString() },
        });
    };

    const updateStoreProfile = async (data: { storeName?: string; email?: string; phone?: string; storeAddress?: string; timezone?: string; taxRate?: number; currency?: string; khrExchangeRate?: number; logo?: string; telegramBotToken?: string; telegramChatId?: string }) => {
        // Only the fields the caller actually passed, each as its own 'set'.
        const ops: ConfigOps = {};
        for (const [key, value] of Object.entries(data)) {
            if (value !== undefined) ops[key] = { op: 'set', value };
        }
        // The shop rate's "last changed" date (Settings shows it; it is
        // reviewed monthly). Only when the rate really changes.
        if (data.khrExchangeRate !== undefined && Number(data.khrExchangeRate) !== Number(config.khrExchangeRate)) {
            ops.khrExchangeRateUpdatedAt = { op: 'set', value: new Date().toISOString() };
        }
        if (Object.keys(ops).length > 0) await updateConfigOps(ops);
    };

    // Telegram groups live in their own table (telegram_notifications), one
    // row per group — never in the config blob (a legacy blob copy went stale
    // the moment another terminal edited it). Commit writes ONE row and Remove
    // deletes ONE id: passing the whole list around meant a screen loaded 20
    // minutes ago re-upserted its stale copy of every OTHER group, silently
    // reverting edits made elsewhere — the APP-1 disease relocated.
    const commitTelegramGroup = async (tc: TelegramConfig) => {
        const { error } = await supabase.from('telegram_notifications').upsert({
            id: tc.id,
            name: tc.name,
            bot_token: tc.botToken,
            chat_id: tc.chatId,
            trigger_statuses: tc.triggerStatuses,
            message_template: tc.messageTemplate,
            note: tc.note
        });
        if (error) {
            console.error("Error upserting telegram config:", error);
            throw new Error(tNow('ui.store.telegram.saveFailed', { error: error.message }));
        }
        setConfig(prev => {
            const list = prev.telegramConfigs || [];
            const exists = list.some(c => c.id === tc.id);
            return { ...prev, telegramConfigs: exists ? list.map(c => (c.id === tc.id ? tc : c)) : [...list, tc] };
        });
    };

    const removeTelegramGroup = async (id: string) => {
        const { error } = await supabase.from('telegram_notifications').delete().eq('id', id);
        if (error) {
            console.error("Error deleting telegram config:", error);
            throw new Error(tNow('ui.store.telegram.removeFailed', { error: error.message }));
        }
        setConfig(prev => ({ ...prev, telegramConfigs: (prev.telegramConfigs || []).filter(c => c.id !== id) }));
    };

    // Timezone
    const updateTimezone = async (timezone: string) => {
        await updateConfigOps({ timezone: { op: 'set', value: timezone } });
    };

    const updateTaxRate = async (taxRate: number) => {
        await updateConfigOps({ taxRate: { op: 'set', value: taxRate } });
    };

    const updateCurrency = async (currency: string) => {
        await updateConfigOps({ currency: { op: 'set', value: currency } });
    };

    // Authentication logic moved to top

    // Warehouse Operations
    const addWarehouse = async (warehouse: Omit<Warehouse, 'id' | 'createdAt' | 'updatedAt'>) => {
        const { data, error } = await supabase.from('warehouses').insert([warehouse]).select().single();
        if (error) throw error;
        setWarehouses(prev => [...prev, { ...data, createdAt: data.created_at, updatedAt: data.updated_at }]);
    };

    const updateWarehouse = async (id: string, updates: Partial<Warehouse>) => {
        const { error } = await supabase.from('warehouses').update(updates).eq('id', id);
        if (error) throw error;
        setWarehouses(prev => prev.map(w => w.id === id ? { ...w, ...updates } : w));
    };

    const deleteWarehouse = async (id: string) => {
        const { error } = await supabase.from('warehouses').delete().eq('id', id);
        if (error) throw error;
        setWarehouses(prev => prev.filter(w => w.id !== id));
    };

    // Warehouses › Default. Stored in app_config (inventorySettings, one
    // field: merge sets it, unsetKeys clears it). A deleted warehouse reads
    // as no default, so no screen preselects a warehouse that is gone.
    const storedDefaultWarehouseId = config.inventorySettings?.defaultWarehouseId || '';
    const defaultWarehouseId = useMemo(
        () => (storedDefaultWarehouseId && warehouses.some(w => w.id === storedDefaultWarehouseId) ? storedDefaultWarehouseId : ''),
        [storedDefaultWarehouseId, warehouses]
    );
    const setDefaultWarehouse = async (id: string) => {
        await updateConfigOps({
            inventorySettings: id
                ? { op: 'merge', value: { defaultWarehouseId: id } }
                : { op: 'unsetKeys', keys: ['defaultWarehouseId'] },
        });
    };

    // Warehouses › Move Stock. One database function
    // (migrations/add_stock_transfers.sql) moves every line or none, refusing
    // more than the source holds; products.stock and FIFO costs are not
    // touched. warehouse_stock is then re-read so every screen sees the move.
    const transferWarehouseStock = async (input: WarehouseTransferInput) => {
        const { error } = await rpcWithSession('transfer_warehouse_stock', {
            p_from: input.fromWarehouseId || null,
            p_to: input.toWarehouseId,
            p_lines: input.lines.map(l => ({ product_id: l.productId, quantity: l.quantity })),
            p_date: input.date,
            p_note: input.note?.trim() || null,
            p_by: currentUser?.id || null,
        });
        if (error) {
            if (/transfer_warehouse_stock/i.test(error.message) && /could not find the function|schema cache|does not exist/i.test(error.message)) {
                throw new Error(tNow('ui.inventory.wh.move.needsUpdate'));
            }
            throw new Error(error.message);
        }
        type WarehouseStockRow = { id: string; warehouse_id: string; product_id: string; quantity: number | string | null; created_at?: string; updated_at?: string };
        const rows = await fetchAll<WarehouseStockRow>((from, to) => supabase
            .from('warehouse_stock')
            .select('*')
            .order('id', { ascending: true })
            .range(from, to), 1000, { label: 'StoreContext.transferWarehouseStock warehouse_stock' });
        setWarehouseStock(rows.map(ws => ({
            ...ws,
            warehouseId: ws.warehouse_id,
            productId: ws.product_id,
            quantity: Number(ws.quantity) || 0,
            createdAt: ws.created_at,
            updatedAt: ws.updated_at
        })));
    };

    return (
        <StoreContext.Provider value={{
            products,
            cart,
            sales,
            restocks, // Added restocks to context
            customers,
            productsUpdatedAt,
            salesUpdatedAt,
            hasMoreOrders,
            isLoadingMore,
            loadMoreOrders,
            users: users,
            roles: config.roles || [],
            addUser,
            updateUser,
            deleteUser,
            addRole,
            updateRole,
            deleteRole,
            purchaseSettings,
            updatePurchaseSettings,
            wholesaleSettings,
            updateWholesaleSettings,
            salesSettings,
            updateSalesSetting,
            warehouses,
            warehouseStock,
            addWarehouse,
            updateWarehouse,
            deleteWarehouse,
            defaultWarehouseId,
            setDefaultWarehouse,
            transferWarehouseStock,
            addToCart,
            removeFromCart,
            updateCartQuantity,
            clearCart,
            processSale,
            addProduct,
            updateProduct,
            deleteProduct,
            deleteProducts,
            setProductsInactive,
            addStock, // Added addStock to context
            receivePurchaseOrder,
            adjustStock, // Added adjustStock to context
            transactions,
            addTransaction,
            updateTransaction,
            deleteTransaction,
            deleteTransactions,
            addOnlineOrder,
            paymentClaimsReady,
            updateOrderStatus,
            updateOrder,
            updateOrders,
            deleteOrders,
            restoreOrders,
            reorderRows,
            addCustomer,
            updateCustomer,
            deleteCustomer,
            shippingCompanies: config.shippingCompanies || [],
            shippingRates: config.shippingRates || {},
            codGetFileCompanies: config.codGetFileCompanies || [],
            setCodGetFileCompany,
            codPaymentMethods,
            setCodPaymentMethod,
            updateShippingRate,
            updateShippingRates,
            trackingUrlTemplates: config.trackingUrlTemplates || {},
            updateTrackingUrlTemplate,
            salesmen: config.salesmen || [],
            categories: config.categories || [],
            addShippingCompany,
            removeShippingCompany,
            addSalesman,
            removeSalesman,
            addCategory,
            removeCategory,
            addPage,
            removePage,
            pages: config.pages || [],
            customDistricts: config.customDistricts || [],
            customCommunes: config.customCommunes || [],
            removedDistrictCodes: config.removedDistrictCodes || [],
            removedCommuneCodes: config.removedCommuneCodes || [],
            addCustomDistrict,
            removeDistrictEntry,
            addCustomCommune,
            removeCommuneEntry,
            restoreDistrictEntry,
            restoreCommuneEntry,
            customerCare,
            addCustomerCare,
            removeCustomerCare,
            rejectionReasons,
            addRejectionReason,
            removeRejectionReason,
            discountPresets,
            addDiscountPreset,
            removeDiscountPreset,
            deliveryTypes,
            courierDeliveryTypes,
            addDeliveryType,
            removeDeliveryType,
            setCourierDeliveryType,
            customerGroups,
            customerGroupMembers,
            addCustomerGroup,
            removeCustomerGroup,
            setCustomerGroup,
            priceLevels,
            addPriceLevel,
            removePriceLevel,
            setPriceLevelGroup,
            cities: config.cities || [],
            addCity,
            removeCity,
            paymentMethods: config.paymentMethods || [],
            addPaymentMethod,
            removePaymentMethod,
            editingOrder,
            setEditingOrder,
            pinnedProductIds: config.pinnedProducts || [],
            toggleProductPin,
            pinnedOrderColumns,
            toggleOrderColumnPin,
            productOrder: config.productOrder || [],
            updateProductOrder,
            updateCart,
            importProducts,
            importOrders,
            bulkRestockOrders,
            backupData,
            restoreData,
            // Authentication
            currentUser,
            login,
            logout,
            hasPermission,
            isLoading,
            storeAddress: config.storeAddress || '',
            storeName: config.storeName || '',
            logo: config.logo || '',
            email: config.email || '',
            phone: config.phone || '',
            telegramBotToken: config.telegramBotToken || '',
            telegramChatId: config.telegramChatId || '',
            telegramConfigs: config.telegramConfigs || [],
            updateStoreAddress,
            updateStoreProfile,
            commitTelegramGroup,
            removeTelegramGroup,
            timezone: config.timezone || 'Asia/Phnom_Penh',
            updateTimezone,
            taxRate: config.taxRate || 0,
            updateTaxRate,
            currency: config.currency || 'USD ($)',
            updateCurrency,
            khrExchangeRate: shopRate(config.khrExchangeRate),
            khrExchangeRateUpdatedAt: config.khrExchangeRateUpdatedAt || null,
            updateKhrExchangeRate,
            blockedCustomers: config.blockedCustomers || [],
            addBlockedCustomer,
            addBlockedCustomers,
            removeBlockedCustomer,
            removeBlockedCustomers,
            updateBlockedCustomer,
            refreshData
        }}>
            {children}
        </StoreContext.Provider>
    );
};

export const useStore = () => {
    const context = useContext(StoreContext);
    if (context === undefined) {
        throw new Error('useStore must be used within a StoreProvider');
    }
    return context;
};
