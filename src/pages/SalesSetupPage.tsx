// Sales Setup — defaults for new sell-side documents (modeled on the reference
// design): a left-nav settings page in the same family as Purchase Setup and
// Wholesale Setup. The Sales Payment section holds the money side — the
// default deposit accounts and the payment request message (app_config
// salesSettings); Defaults keeps the quotation validity and, read-only under
// "Not used yet", the designed fields that have no retail consumer, with what
// the app does today, instead of inputs that look saved but aren't. Page Name, Shipping
// Company (with each courier's cost per parcel, tracking link and "Get File
// books the COD receipt"), Pay By, Salesmen, Customer Care and Provinces are
// real, store-backed settings. The remaining sections are placeholders until their own data
// model exists.
import React, { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    SlidersHorizontal, Tag, Tags, Users, MapPin, Percent, Truck, Ban, Landmark,
    Megaphone, Building2, Plus, Trash2, Wallet, UserCheck, Headphones, Banknote
} from 'lucide-react';
import { useHeader } from '../context/HeaderContext';
import { useStore } from '../context/StoreContext';
import { useToast } from '../context/ToastContext';
import { useLanguage } from '../context/LanguageContext';
import { fill } from '../i18n/translate';
// The Provinces section: address tree (gazetteer + custom/hidden districts
// and communes) with the Shipping Points in each commune.
import ProvincesSection from './salesSetup/ProvincesSection';
import { getFileBooksCod, isCashBankAccount, isCodPaymentMethod, isCodReceivableAccount, statusAccountKey, type PayStatusAccountKind } from '../utils/cashBankAccounts';
import { isKhrAccountName } from '../utils/currency';
import { useAccounting } from '../hooks/useAccounting';
import type { Sale, SalesSettings } from '../types';
import { discountPresetProblem, discountPresetValueLabel } from '../utils/discountPresets';
import { courierDeliveryType } from '../utils/deliveryTypes';
import { phonesInGroup } from '../utils/customerGroups';
import { priceLevelPctLabel, priceLevelProblem } from '../utils/priceLevels';
import { formatPhoneDisplay } from '../utils/telecom';
import { MAX_QUOTATION_VALIDITY_DAYS, quotationValidityDays, quotationValidityInput } from '../utils/quotationValidity';
import {
    DEFAULT_PAYMENT_REQUEST_MESSAGE, MAX_PAYMENT_REQUEST_LENGTH, PAYMENT_REQUEST_FIELDS, fillPaymentRequest,
    paymentRequestInput, paymentRequestTemplate, paymentRequestText, unknownPaymentRequestFields,
} from '../utils/paymentRequest';
import { DEFAULT_TRACKING_TEMPLATES, detectCarrier } from '../utils/tracking';

type SectionKey =
    | 'defaults' | 'paymentTerms' | 'priceLevels' | 'customerGroups' | 'provinces'
    | 'discounts' | 'deliveryTypes' | 'rejectionReasons' | 'openingBalances'
    | 'pageNames' | 'shippingCompanies' | 'payBy' | 'salesPayment' | 'salesmen' | 'customerCare';

const SECTIONS: { key: SectionKey; label: string; icon: React.ComponentType<{ size?: number }> }[] = [
    { key: 'defaults', label: 'Defaults', icon: SlidersHorizontal },
    { key: 'salesPayment', label: 'Sales Payment', icon: Banknote },
    { key: 'payBy', label: 'Pay By', icon: Wallet },
    { key: 'paymentTerms', label: 'Payment Terms', icon: Tag },
    { key: 'priceLevels', label: 'Price Levels', icon: Tags },
    { key: 'customerGroups', label: 'Customer Groups', icon: Users },
    { key: 'provinces', label: 'Provinces', icon: MapPin },
    { key: 'discounts', label: 'Discounts', icon: Percent },
    { key: 'deliveryTypes', label: 'Delivery Types', icon: Truck },
    { key: 'pageNames', label: 'Page Name', icon: Megaphone },
    { key: 'shippingCompanies', label: 'Shipping Company', icon: Building2 },
    { key: 'salesmen', label: 'Salesmen', icon: UserCheck },
    { key: 'customerCare', label: 'Customer Care', icon: Headphones },
    { key: 'rejectionReasons', label: 'Rejection Reasons', icon: Ban },
    { key: 'openingBalances', label: 'Opening Balances', icon: Landmark },
];

// Sections not in this set fall through to the "reserved" placeholder below.
const LIST_SECTIONS = new Set<SectionKey>(['pageNames', 'shippingCompanies', 'payBy', 'salesmen', 'customerCare', 'provinces', 'rejectionReasons', 'discounts', 'deliveryTypes', 'customerGroups', 'priceLevels']);

// A name as orders compare it: zero-width characters and outer whitespace
// dropped (one live page name carried a trailing U+200B, so the same name
// must not read as two).
const canonName = (s?: string | null) => (s || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();

// How many orders carry each name, keyed by its canonical form.
const countNames = (sales: Sale[], pick: (s: Sale) => string | null | undefined) => {
    const m = new Map<string, { name: string; count: number }>();
    for (const s of sales) {
        const name = canonName(pick(s));
        if (!name) continue;
        const row = m.get(name);
        if (row) row.count++; else m.set(name, { name, count: 1 });
    }
    return m;
};
type NameUsage = ReturnType<typeof countNames>;

// Names orders use that the list is missing (removed, or never added): they
// are invisible to the pick lists and filters, so offer them back.
const unlistedOf = (usage: NameUsage, listed: string[]) => {
    const have = new Set(listed.map(canonName));
    return [...usage.values()].filter(r => !have.has(r.name)).sort((a, b) => b.count - a.count);
};

// Add/remove UI for a flat string list backed by the store's config blob
// (same data CheckoutForm's gear-icon ConfigModal edits — this just gives it
// a proper home in Setup instead of only being reachable mid-checkout).
const SetupListSection: React.FC<{
    title: string; placeholder: string; items: string[];
    onAdd: (name: string) => Promise<unknown>; onRemove: (name: string) => Promise<unknown>;
    // Optional: a line of help under the title, and per-row fields under each item.
    help?: string; renderRowExtra?: (item: string) => React.ReactNode;
    // Optional: a row this list cannot remove shows this note instead of the
    // Remove button (e.g. a Customer Care name that comes from Users).
    lockedNote?: (item: string) => string | null;
    // Optional: how many orders carry a name — removing an in-use one asks
    // first — and names on orders the list is missing, offered back.
    usage?: NameUsage;
    unlisted?: { name: string; count: number }[];
}> = ({ title, placeholder, items, onAdd, onRemove, help, renderRowExtra, lockedNote, usage, unlisted }) => {
    const { showToast } = useToast();
    const { t } = useLanguage();
    const [draft, setDraft] = useState('');
    const [busy, setBusy] = useState(false);

    const reportError = (err: any) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: err?.message || t('ui.admin.salesSetup.unknownError') }), 'error');

    const saveAdd = (name: string) => {
        if (!name || busy) return;
        // Already listed: nothing to save (the database would skip it too).
        if (items.includes(name)) return;
        setBusy(true);
        Promise.resolve(onAdd(name)).catch(reportError).finally(() => setBusy(false));
    };
    const handleAdd = () => {
        const name = draft.trim();
        if (busy) return;
        saveAdd(name);
        setDraft('');
    };

    // One save at a time, like add: a list saved whole (defaults on screen)
    // must not be built from a read taken before another remove landed.
    const handleRemove = (name: string) => {
        if (busy) return;
        const n = usage?.get(canonName(name))?.count || 0;
        if (n > 0 && !window.confirm(fill(t('ui.admin.salesSetup.confirmRemoveUsed'), { name, n }))) return;
        setBusy(true);
        Promise.resolve(onRemove(name)).catch(reportError).finally(() => setBusy(false));
    };

    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{title}</div>
            {help && <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>{help}</p>}
            <div style={{ display: 'flex', gap: '8px' }}>
                <input
                    type="text" value={draft} placeholder={placeholder} className="search-input"
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
                    style={{ flex: 1, padding: '9px 12px' }}
                />
                <button onClick={handleAdd} disabled={!draft.trim() || busy} className="primary-button"
                    style={{ padding: '0 14px', cursor: (!draft.trim() || busy) ? 'not-allowed' : 'pointer', opacity: (!draft.trim() || busy) ? 0.6 : 1 }}>
                    <Plus size={16} />
                </button>
            </div>
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {items.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{t('ui.admin.salesSetup.noneYet')}</div>
                ) : items.map(item => (
                    <div key={item} style={{ padding: '9px 12px', borderBottom: '1px solid var(--color-border)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '13px', color: 'var(--color-text-main)' }}>
                            <span style={{ fontWeight: renderRowExtra ? 600 : 400 }}>{item}</span>
                            {lockedNote?.(item) ? (
                                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{lockedNote(item)}</span>
                            ) : <button onClick={() => handleRemove(item)} title={fill(t('ui.admin.salesSetup.removeItem'), { name: item })} aria-label={fill(t('ui.admin.salesSetup.removeItem'), { name: item })} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', display: 'flex', alignItems: 'center' }}>
                                <Trash2 size={15} />
                            </button>}
                        </div>
                        {renderRowExtra && renderRowExtra(item)}
                    </div>
                ))}
            </div>
            {!!unlisted?.length && (
                <div style={{ border: '1px dashed var(--color-border)', borderRadius: '10px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--color-text-main)' }}>{t('ui.admin.salesSetup.unlistedTitle')}</div>
                    <p style={{ margin: 0, fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>{t('ui.admin.salesSetup.unlistedHelp')}</p>
                    {unlisted.map(u => (
                        <div key={u.name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--color-text-main)' }}>
                            <span>{u.name} <span style={{ color: 'var(--color-text-secondary)', fontSize: '12px' }}>· {fill(t('ui.admin.salesSetup.unlistedCount'), { n: u.count })}</span></span>
                            <button onClick={() => saveAdd(u.name)} disabled={busy}
                                title={fill(t('ui.admin.salesSetup.restoreItem'), { name: u.name })} aria-label={fill(t('ui.admin.salesSetup.restoreItem'), { name: u.name })}
                                style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: '1px solid var(--color-border)', borderRadius: '7px', padding: '4px 9px', color: 'var(--color-primary)', fontSize: '12px', fontWeight: 600, cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1 }}>
                                <Plus size={13} /> {t('ui.admin.salesSetup.restoreAction')}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};

// A courier's cost per parcel (app_config shippingRates — the Shipping
// report's rates) and tracking link (trackingUrlTemplates, {tracking} = the
// waybill number; J&T has a built-in one). Each saves on blur / Enter, and
// only when it changed, as a write scoped to its own key.
const ShippingCompanyFields: React.FC<{ company: string }> = ({ company }) => {
    const { shippingRates, updateShippingRate, trackingUrlTemplates, updateTrackingUrlTemplate } = useStore();
    const { showToast } = useToast();
    const { t } = useLanguage();
    const idBase = useId();
    const savedRate = shippingRates?.[company];
    const savedLink = trackingUrlTemplates?.[company] || '';
    const carrier = detectCarrier(company);
    const builtIn = carrier ? DEFAULT_TRACKING_TEMPLATES[carrier] : '';
    const [rate, setRate] = useState<string | null>(null);
    const [link, setLink] = useState<string | null>(null);
    const fail = (err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error');
    const commitRate = () => {
        if (rate === null) return;
        const typed = rate.trim();
        setRate(null);
        const val = typed === '' ? 0 : Number(typed);
        if (!Number.isFinite(val) || val < 0) { showToast(t('ui.admin.salesSetup.courier.badRate'), 'error'); return; }
        if (Math.round(val * 100) === Math.round((savedRate || 0) * 100)) return;
        updateShippingRate(company, Math.round(val * 100) / 100).catch(fail);
    };
    const commitLink = () => {
        if (link === null) return;
        const typed = link.trim();
        setLink(null);
        if (typed === savedLink.trim()) return;
        updateTrackingUrlTemplate(company, typed).catch(fail);
    };
    const enterBlurs = (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') e.currentTarget.blur(); };
    return (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(110px, 140px) 1fr', gap: '10px', marginTop: '8px' }}>
            <div>
                <label htmlFor={idBase + '-rate'} style={{ ...labelStyle, fontSize: '11.5px', marginBottom: '4px' }}>{t('ui.admin.salesSetup.courier.costPerParcel')}</label>
                <input id={idBase + '-rate'} type="number" min="0" step="0.01" inputMode="decimal" className="setup-field"
                    value={rate !== null ? rate : (savedRate ? String(savedRate) : '')} placeholder="0.00"
                    onChange={e => setRate(e.target.value)} onBlur={commitRate} onKeyDown={enterBlurs}
                    style={{ ...inputStyle, padding: '7px 10px' }} />
            </div>
            <div style={{ minWidth: 0 }}>
                <label htmlFor={idBase + '-link'} style={{ ...labelStyle, fontSize: '11.5px', marginBottom: '4px' }}>{t('ui.admin.salesSetup.courier.trackingLink')}</label>
                <input id={idBase + '-link'} type="url" className="setup-field"
                    value={link !== null ? link : savedLink}
                    placeholder={builtIn ? fill(t('ui.admin.salesSetup.courier.builtIn'), { url: builtIn }) : 'https://carrier.example/track?no={tracking}'}
                    onChange={e => setLink(e.target.value)} onBlur={commitLink} onKeyDown={enterBlurs}
                    style={{ ...inputStyle, padding: '7px 10px', fontSize: '12px' }} />
            </div>
        </div>
    );
};

// A card of ticks over one of the lists above (a courier, a Pay By): each
// tick saves on its own (append / removeItems), like the lists themselves.
// `labels` is the i18n branch: title, help, on, off.
const TickListSection: React.FC<{
    labels: string;
    items: string[];
    list: string[];
    isOn: (list: readonly string[], name: string) => boolean;
    save: (name: string, on: boolean) => Promise<void>;
}> = ({ labels, items, list, isOn, save }) => {
    const { showToast } = useToast();
    const { t } = useLanguage();
    const [busy, setBusy] = useState<string | null>(null);
    const toggle = (name: string, on: boolean) => {
        if (busy) return;
        setBusy(name);
        save(name, on)
            .catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'))
            .finally(() => setBusy(null));
    };
    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t(`${labels}.title`)}</div>
            <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>{t(`${labels}.help`)}</p>
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {items.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{t('ui.admin.salesSetup.noneYet')}</div>
                ) : items.map(name => {
                    const on = isOn(list, name);
                    return (
                        <label key={name} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 12px', borderBottom: '1px solid var(--color-border)', fontSize: '13px', color: 'var(--color-text-main)', cursor: busy ? 'wait' : 'pointer' }}>
                            <input type="checkbox" checked={on} disabled={!!busy} onChange={e => toggle(name, e.target.checked)}
                                style={{ width: '16px', height: '16px', cursor: busy ? 'wait' : 'pointer' }} />
                            <span style={{ flex: 1 }}>{name}</span>
                            <span style={{ fontSize: '12px', color: on ? '#4c5fd0' : 'var(--color-text-secondary)', fontWeight: on ? 600 : 400 }}>
                                {on ? t(`${labels}.on`) : t(`${labels}.off`)}
                            </span>
                        </label>
                    );
                })}
            </div>
        </div>
    );
};

// Which couriers' "Get File" books the order's receipt at once to 1210 COD
// receivable (courier) — app_config.codGetFileCompanies, read by the
// database's set_order_payment (migrations/add_order_payment_functions.sql).
const CodGetFileSection: React.FC = () => {
    const { shippingCompanies, codGetFileCompanies, setCodGetFileCompany } = useStore();
    return <TickListSection labels="ui.admin.salesSetup.codGetFile" items={shippingCompanies} list={codGetFileCompanies}
        isOn={getFileBooksCod} save={setCodGetFileCompany} />;
};

// Which Pay By methods mean "the courier collects": an order paid by one of
// them opens the Settle / Record Receipt / Checkout "អ្នកដឹកប្រមូល (COD)"
// box ticked, so its receipt lands on 1210 COD receivable (courier) —
// app_config.codPaymentMethods, also read by set_order_payment
// (wp_internal.op_cod_method) when a save says nothing about the flag.
// Never saved: a Method named COD, if there is one.
const CodMethodsSection: React.FC = () => {
    const { paymentMethods, codPaymentMethods, setCodPaymentMethod } = useStore();
    return <TickListSection labels="ui.admin.salesSetup.codMethods" items={paymentMethods} list={codPaymentMethods}
        isOn={isCodPaymentMethod} save={setCodPaymentMethod} />;
};

// ── Styles (the flat-card family used across the app's other Setup pages) ──
// var(--color-text-secondary), not --color-text-muted, for caption/help copy:
// at this 12-12.5px size --color-text-muted falls under the WCAG AA 4.5:1
// minimum on both the light and dark surface tokens; text-secondary clears it.
const cardStyle: React.CSSProperties = { background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '12px' };
const labelStyle: React.CSSProperties = { display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '6px' };
const helpStyle: React.CSSProperties = { fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.45, marginTop: '6px' };
// className (not just the inline style) so .setup-field:focus below can draw a
// ring — an inline style has no :focus state of its own, and this page would
// otherwise suppress the browser's default outline with nothing to replace it.
const inputStyle: React.CSSProperties = {
    width: '100%', padding: '9px 12px', borderRadius: '8px', border: '1px solid var(--color-border)',
    background: 'var(--color-bg)', color: 'var(--color-text-main)', fontSize: '13px', outline: 'none', boxSizing: 'border-box',
};

// Defaults › Default deposit account: the cash/bank account retail receipts,
// deposits and delivery fees go to when nobody picks one — one for USD, one
// for riel (app_config salesSettings). Pre-selected in the Settle, Deposit,
// Delivery Fee and Record Receipt forms, and used by bulk Paid, the Orders
// Management drawer and Customer Payment › Post Now. A Cash method still goes
// to Cash on Hand of that currency, and a COD receipt stays on 1210. Each
// select saves on change, as its own field.
const DepositAccountDefaults: React.FC<{ fieldId: (name: string) => string }> = ({ fieldId }) => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { salesSettings, updateSalesSetting } = useStore();
    const { accounts, fetchAccounts } = useAccounting();
    React.useEffect(() => { fetchAccounts(); }, [fetchAccounts]);
    const cashBank = React.useMemo(() => accounts
        // Never Petty Cash: a customer's payment is not received into the
        // petty-cash float (the Settle form leaves it out too).
        .filter(a => a.is_active !== false && isCashBankAccount(a) && !/petty/i.test(a.account_name))
        .sort((a, b) => (a.account_code || '').localeCompare(b.account_code || '')), [accounts]);
    const rows: { key: keyof SalesSettings; khr: boolean; label: string }[] = [
        { key: 'defaultDepositAccountId', khr: false, label: t('ui.admin.salesSetup.depositAccountUsd') },
        { key: 'defaultDepositAccountIdKhr', khr: true, label: t('ui.admin.salesSetup.depositAccountKhr') },
    ];
    const save = (key: keyof SalesSettings, value: string) => {
        updateSalesSetting(key, value).catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'),
            { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'));
    };
    return (
        <div>
            <div style={labelStyle}>{t('ui.admin.salesSetup.depositAccount')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                {rows.map(r => {
                    const list = cashBank.filter(a => isKhrAccountName(a.account_name) === r.khr);
                    const current = String(salesSettings[r.key] || '');
                    // A saved account that was removed or deactivated reads as
                    // Automatic (the posting helpers ignore it the same way).
                    const value = list.some(a => a.id === current) ? current : '';
                    return (
                        <div key={r.key}>
                            <label htmlFor={fieldId(r.key)} style={{ ...labelStyle, fontWeight: 500 }}>{r.label}</label>
                            <select id={fieldId(r.key)} value={value} className="setup-field" style={{ ...inputStyle, cursor: 'pointer' }}
                                onChange={e => save(r.key, e.target.value)}>
                                <option value="">{t('ui.admin.salesSetup.depositAccountAuto')}</option>
                                {list.map(a => <option key={a.id} value={a.id}>{a.account_code} · {a.account_name}</option>)}
                            </select>
                        </div>
                    );
                })}
            </div>
            <div style={helpStyle}>{t('ui.admin.salesSetup.depositAccountHelp')}</div>
        </div>
    );
};

// Sales Payment › Account by Pay Status: each money-carrying Pay Status —
// Deposit, Paid (any settle/receipt), PdFee (delivery fee) — can book to
// its own cash/bank account, USD and riel separately; Automatic falls back
// to the default deposit account below (depositDefaultFor). Collected and
// a booked Get File always debit the COD receivable (1210, or 1220 for a
// deliveryman), so they are listed read-only. Each select saves on change.
const StatusAccountsBlock: React.FC<{ fieldId: (name: string) => string }> = ({ fieldId }) => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { salesSettings, updateSalesSetting } = useStore();
    const { accounts, fetchAccounts } = useAccounting();
    React.useEffect(() => { fetchAccounts(); }, [fetchAccounts]);
    const cashBank = React.useMemo(() => accounts
        .filter(a => a.is_active !== false && isCashBankAccount(a) && !/petty/i.test(a.account_name))
        .sort((a, b) => (a.account_code || '').localeCompare(b.account_code || '')), [accounts]);
    const save = (key: keyof SalesSettings, value: string) => {
        updateSalesSetting(key, value).catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'),
            { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'));
    };
    const statuses: { kind: PayStatusAccountKind; label: string }[] = [
        { kind: 'Deposit', label: t('dashboard2.pay.Deposit') },
        { kind: 'Paid', label: t('dashboard2.pay.Paid') },
        { kind: 'PdFee', label: t('dashboard2.pay.PdFee') },
    ];
    const currencies: { khr: boolean; label: string }[] = [
        { khr: false, label: t('ui.admin.salesSetup.depositAccountUsd') },
        { khr: true, label: t('ui.admin.salesSetup.depositAccountKhr') },
    ];
    return (
        <div>
            <div style={labelStyle}>{t('ui.admin.salesSetup.statusAccounts')}</div>
            <div style={{ display: 'grid', gap: '12px' }}>
                {statuses.map(s => (
                    <section key={s.kind} aria-label={s.label} style={{ border: '1px solid var(--color-border)', borderRadius: '10px', padding: '12px 14px' }}>
                        <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text-main)', marginBottom: '8px' }}>{s.label}</div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                            {currencies.map(c => {
                                const key = statusAccountKey(s.kind, c.khr ? 'KHR' : 'USD') as keyof SalesSettings;
                                const list = cashBank.filter(a => isKhrAccountName(a.account_name) === c.khr);
                                const current = (salesSettings[key] as string | undefined) || '';
                                // A removed/deactivated account reads as
                                // Automatic (the pickers skip it the same way).
                                const value = list.some(a => a.id === current) ? current : '';
                                return (
                                    <div key={key}>
                                        <label htmlFor={fieldId(key)} style={{ ...labelStyle, fontWeight: 500 }}>{c.label}</label>
                                        <select id={fieldId(key)} value={value} className="setup-field" style={{ ...inputStyle, cursor: 'pointer' }}
                                            onChange={e => save(key, e.target.value)}>
                                            <option value="">{t('ui.admin.salesSetup.statusAccountAuto')}</option>
                                            {list.map(a => <option key={a.id} value={a.id}>{a.account_code} · {a.account_name}</option>)}
                                        </select>
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                ))}
                <section aria-label={t('dashboard2.pay.Collected')} style={{ border: '1px solid var(--color-border)', borderRadius: '10px', padding: '12px 14px' }}>
                    <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text-main)', marginBottom: '8px' }}>
                        {t('dashboard2.pay.Collected')} · {t('ui.components.getFile.title')}
                    </div>
                    {(() => {
                        // These statuses book a COD RECEIVABLE, never cash/bank:
                        // the pick here is which receivable Collected opens on
                        // (the popup's "Money held by" default); each order can
                        // still choose, and Get File stays the courier's 1210.
                        const codList = accounts
                            .filter(a => a.is_active !== false && a.account_type === 'Asset' && isCodReceivableAccount(a))
                            .sort((a, b) => (a.account_code || '').localeCompare(b.account_code || ''));
                        const current = salesSettings.statusAccountCollected || '';
                        const value = codList.some(a => a.id === current) ? current : '';
                        return (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                                <div>
                                    <label htmlFor={fieldId('statusAccountCollected')} style={{ ...labelStyle, fontWeight: 500 }}>{t('ui.admin.salesSetup.statusAccountCollectedLabel')}</label>
                                    <select id={fieldId('statusAccountCollected')} value={value} className="setup-field" style={{ ...inputStyle, cursor: 'pointer' }}
                                        onChange={e => save('statusAccountCollected', e.target.value)}>
                                        <option value="">{t('ui.admin.salesSetup.statusAccountCollectedAuto')}</option>
                                        {codList.map(a => <option key={a.id} value={a.id}>{a.account_code} · {a.account_name}</option>)}
                                    </select>
                                </div>
                            </div>
                        );
                    })()}
                    {/* The old, pre-booking behavior on request: Collected as
                        a plain tracking status. The server twin reading this
                        is wp_internal.op_collected_books_cod. */}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px', fontSize: '13px', color: 'var(--color-text-main)', cursor: 'pointer' }}>
                        <input
                            type="checkbox"
                            checked={!!salesSettings.collectedStatusOnly}
                            onChange={e => updateSalesSetting('collectedStatusOnly', e.target.checked).catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'),
                                { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'))}
                        />
                        <span>{t('ui.admin.salesSetup.collectedStatusOnly')}</span>
                    </label>
                    <div style={{ ...helpStyle, marginTop: '4px' }}>{t('ui.admin.salesSetup.collectedStatusOnlyHint')}</div>
                    <div style={{ ...helpStyle, marginTop: '8px' }}>{t('ui.admin.salesSetup.statusAccountsCod')}</div>
                </section>
            </div>
            <div style={helpStyle}>{t('ui.admin.salesSetup.statusAccountsHelp')}</div>
        </div>
    );
};

// Defaults › Quotation validity (days): CRM › Quotations pre-fills a new
// quote's Valid until with today + this. Saves on leaving the field (or
// Enter) as its own salesSettings field; empty clears it.
const QuotationValidityDefault: React.FC<{ fieldId: (name: string) => string }> = ({ fieldId }) => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { salesSettings, updateSalesSetting } = useStore();
    const saved = quotationValidityDays(salesSettings.quotationValidityDays);
    const savedText = saved === null ? '' : String(saved);
    const [draft, setDraft] = useState(savedText);
    const [bad, setBad] = useState(false);
    const [saving, setSaving] = useState(false);
    // Follow a save made elsewhere (another tab, another user).
    React.useEffect(() => { setDraft(savedText); setBad(false); }, [savedText]);
    const commit = () => {
        if (saving) return; // one save at a time (Enter, then the blur that follows)
        const value = quotationValidityInput(draft);
        if (value === null) { setBad(true); return; }
        setBad(false);
        if (value === savedText) { setDraft(savedText); return; }
        setSaving(true);
        updateSalesSetting('quotationValidityDays', value)
            .catch((err: unknown) => {
                setDraft(savedText);
                showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error');
            })
            .finally(() => setSaving(false));
    };
    const id = fieldId('quotationValidityDays');
    return (
        <div>
            <label htmlFor={id} style={labelStyle}>{t('ui.admin.salesSetup.quotationValidity')}</label>
            {/* type=text: a number input reports unparseable text ("14e") as "",
                which would read as Clear; quotationValidityInput judges the raw text.
                readOnly while saving keeps keyboard focus (disabled would drop it). */}
            <input id={id} type="text" inputMode="numeric" autoComplete="off"
                className="setup-field" style={{ ...inputStyle, maxWidth: '160px' }}
                value={draft} readOnly={saving} aria-busy={saving} placeholder={t('ui.admin.salesSetup.quotationValidityNone')}
                aria-invalid={bad} aria-describedby={`${id}-help`}
                onChange={e => { setDraft(e.target.value); setBad(false); }}
                onBlur={commit}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }} />
            <div id={`${id}-help`} style={{ ...helpStyle, color: bad ? 'var(--color-red)' : helpStyle.color }}>
                {bad ? fill(t('ui.admin.salesSetup.quotationValidityBad'), { max: MAX_QUOTATION_VALIDITY_DAYS }) : t('ui.admin.salesSetup.quotationValidityHelp')}
            </div>
        </div>
    );
};

// Defaults › Payment request message: the text Order Details › Copy payment
// request fills from an order. Saves on leaving the box (empty, or the
// default text, goes back to the default); a sample shows the result.
const PAYMENT_REQUEST_SAMPLE: Record<string, string> = {
    name: 'Sok Dara', phone: '012 345 678', order: '07', date: '20-11-2026',
    items: ['- Rice cooker x1 ($25.00)', '- Kettle x2 ($20.00)'].join('\n'), total: '$45.00', paid: '$10.00',
    due: '$35.00', dueKhr: '៛143,500', page: 'Romdoul Page', store: 'Romdoul',
};
const PaymentRequestDefault: React.FC<{ fieldId: (name: string) => string }> = ({ fieldId }) => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { salesSettings, updateSalesSetting, storeName } = useStore();
    const savedRaw = typeof salesSettings.paymentRequestMessage === 'string' ? salesSettings.paymentRequestMessage : '';
    const current = paymentRequestTemplate(savedRaw);
    const [draft, setDraft] = useState(current);
    const [saving, setSaving] = useState(false);
    // Follow a save made elsewhere (another tab, another user).
    React.useEffect(() => { setDraft(current); }, [current]);
    // The saved text's length (ends trimmed), the same rule the save uses.
    const savedLength = paymentRequestText(draft).length;
    const tooLong = paymentRequestInput(draft) === null;
    const unknown = unknownPaymentRequestFields(draft);
    const save = (value: string) => {
        if (saving) return;
        if (value === (savedRaw.trim() ? savedRaw : '')) { setDraft(paymentRequestTemplate(value)); return; }
        setSaving(true);
        updateSalesSetting('paymentRequestMessage', value)
            .catch((err: unknown) => {
                setDraft(current);
                showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error');
            })
            .finally(() => setSaving(false));
    };
    const commit = () => {
        const value = paymentRequestInput(draft);
        if (value === null) return; // too long: the message below says so
        save(value);
    };
    const id = fieldId('paymentRequestMessage');
    const preview = fillPaymentRequest(draft, { ...PAYMENT_REQUEST_SAMPLE, store: storeName || PAYMENT_REQUEST_SAMPLE.store });
    const isDefault = !savedRaw.trim();
    return (
        <div>
            <label htmlFor={id} style={labelStyle}>{t('ui.admin.salesSetup.paymentRequestMessage')}</label>
            {/* readOnly while saving keeps focus (disabled would drop it). */}
            <textarea id={id} className="setup-field" rows={8} value={draft} readOnly={saving} aria-busy={saving}
                aria-invalid={tooLong} aria-describedby={`${id}-help`}
                style={{ ...inputStyle, fontFamily: 'inherit', lineHeight: 1.45, resize: 'vertical' }}
                onChange={e => setDraft(e.target.value)} onBlur={commit} />
            <div id={`${id}-help`} style={helpStyle}>
                {t('ui.admin.salesSetup.paymentRequestHelp')}{' '}
                {PAYMENT_REQUEST_FIELDS.map((f, i) => <React.Fragment key={f}>{i ? ' ' : ''}<code>{'{' + f + '}'}</code></React.Fragment>)}
            </div>
            {tooLong && (
                <div role="alert" style={{ ...helpStyle, color: 'var(--color-red)' }}>
                    {fill(t('ui.admin.salesSetup.paymentRequestTooLong'), { max: MAX_PAYMENT_REQUEST_LENGTH, n: savedLength })}
                </div>
            )}
            {!tooLong && unknown.length > 0 && (
                <div role="status" style={{ ...helpStyle, color: 'var(--color-text-main)' }}>
                    {fill(t('ui.admin.salesSetup.paymentRequestUnknown'), { fields: unknown.map(f => '{' + f + '}').join(', ') })}
                </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px', flexWrap: 'wrap' }}>
                <span style={{ ...helpStyle, marginTop: 0 }}>{t(isDefault ? 'ui.admin.salesSetup.paymentRequestIsDefault' : 'ui.admin.salesSetup.paymentRequestIsCustom')}</span>
                {!isDefault && (
                    <button type="button" className="secondary-button" disabled={saving}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => { setDraft(DEFAULT_PAYMENT_REQUEST_MESSAGE); save(''); }}
                        style={{ padding: '5px 10px', fontSize: '12px' }}>
                        {t('ui.admin.salesSetup.paymentRequestReset')}
                    </button>
                )}
            </div>
            <div style={{ ...labelStyle, fontWeight: 500, marginTop: '12px' }}>{t('ui.admin.salesSetup.paymentRequestPreview')}</div>
            <pre style={{ margin: 0, padding: '10px 12px', borderRadius: '8px', background: 'var(--color-bg)', border: '1px dashed var(--color-border)', fontFamily: 'inherit', fontSize: '12.5px', color: 'var(--color-text-main)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.45 }}>
                {preview}
            </pre>
        </div>
    );
};

// Delivery Types › each shipping company's type. An order shows its
// courier's type (Orders "Delivery type" column), past orders too, so this
// is the only place a type is set. Each select saves on change.
const CourierDeliveryTypes: React.FC = () => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { shippingCompanies, deliveryTypes, courierDeliveryTypes, setCourierDeliveryType } = useStore();
    const idBase = useId();
    const [busy, setBusy] = useState<string | null>(null);
    const change = (company: string, type: string) => {
        if (busy) return;
        setBusy(company);
        setCourierDeliveryType(company, type)
            .catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'))
            .finally(() => setBusy(null));
    };
    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
                <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t('ui.admin.salesSetup.deliveryType.byCourier')}</div>
                <div style={helpStyle}>{t('ui.admin.salesSetup.deliveryType.byCourierHelp')}</div>
            </div>
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {shippingCompanies.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{t('ui.admin.salesSetup.noneYet')}</div>
                ) : shippingCompanies.map((company, i) => {
                    const current = courierDeliveryType(courierDeliveryTypes, company);
                    // A type removed from the list (or another spelling) still shows.
                    const options = current && !deliveryTypes.includes(current) ? [...deliveryTypes, current] : deliveryTypes;
                    return (
                        <div key={company} style={{ display: 'grid', gridTemplateColumns: 'minmax(110px, 1fr) minmax(150px, 1.4fr)', gap: '10px', alignItems: 'center', padding: '8px 14px', borderTop: i ? '1px solid var(--color-border)' : 'none' }}>
                            <label htmlFor={`${idBase}-${i}`} style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text-main)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{company}</label>
                            <select id={`${idBase}-${i}`} className="setup-field" value={current} disabled={!!busy}
                                onChange={e => change(company, e.target.value)} style={{ ...inputStyle, padding: '7px 10px', cursor: 'pointer' }}>
                                <option value="">{t('ui.admin.salesSetup.deliveryType.none')}</option>
                                {options.map(o => <option key={o} value={o}>{o}</option>)}
                            </select>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

// Customer Groups: the list, and who is in each group (tagged from the
// Orders "Customer group" column; a customer is their phone). Removing a
// group with customers in it asks first: they all go back to no group.
const CustomerGroupsSection: React.FC = () => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { customerGroups, customerGroupMembers, addCustomerGroup, removeCustomerGroup, setCustomerGroup } = useStore();
    const [busy, setBusy] = useState<string | null>(null);
    const removeGroup = async (name: string) => {
        const n = phonesInGroup(customerGroupMembers, name).length;
        if (n > 0 && !window.confirm(fill(t('ui.admin.salesSetup.customerGroup.confirmRemove'), { name, n }))) return;
        await removeCustomerGroup(name);
    };
    const untag = (phone: string) => {
        if (busy) return;
        setBusy(phone);
        setCustomerGroup(phone, '')
            .catch((err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error'))
            .finally(() => setBusy(null));
    };
    // Groups in list order, then any group still on a member but no longer listed.
    const groupsShown = [...customerGroups];
    for (const m of Object.values(customerGroupMembers)) {
        if (!groupsShown.some(g => g.trim().toLowerCase() === m.group.toLowerCase())) groupsShown.push(m.group);
    }
    const total = Object.keys(customerGroupMembers).length;
    return (
        <div style={{ flex: '1 1 560px', maxWidth: '680px', display: 'grid', gap: '20px' }}>
            <SetupListSection title={t('ui.admin.salesSetup.sections.customerGroups')} placeholder={t('ui.admin.salesSetup.customerGroup.add')} items={customerGroups}
                onAdd={addCustomerGroup} onRemove={removeGroup} help={t('ui.admin.salesSetup.customerGroup.help')} />
            <div style={{ ...cardStyle, padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                    <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{fill(t('ui.admin.salesSetup.customerGroup.members'), { n: total })}</div>
                    <div style={helpStyle}>{t('ui.admin.salesSetup.customerGroup.membersHelp')}</div>
                </div>
                {total === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)', borderRadius: '10px' }}>{t('ui.admin.salesSetup.customerGroup.noMembers')}</div>
                ) : groupsShown.map(group => {
                    const phones = phonesInGroup(customerGroupMembers, group)
                        .sort((a, b) => (customerGroupMembers[a].name || a).localeCompare(customerGroupMembers[b].name || b));
                    if (phones.length === 0) return null;
                    return (
                        <section key={group} aria-label={group} style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                            <div style={{ padding: '8px 14px', background: 'var(--color-bg)', fontSize: '12.5px', fontWeight: 700, color: 'var(--color-text-main)' }}>{group} · {phones.length}</div>
                            <div style={{ maxHeight: '320px', overflowY: 'auto' }}>
                                {phones.map(phone => {
                                    const name = customerGroupMembers[phone].name;
                                    const label = fill(t('ui.admin.salesSetup.customerGroup.removeMember'), { name: name || formatPhoneDisplay(phone) || phone, group });
                                    return (
                                        <div key={phone} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '7px 14px', borderTop: '1px solid var(--color-border)', fontSize: '13px' }}>
                                            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text-main)' }}>{name || '—'}</span>
                                            <span style={{ color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>{formatPhoneDisplay(phone) || phone}</span>
                                            <button type="button" onClick={() => untag(phone)} disabled={!!busy} title={label} aria-label={label}
                                                style={{ background: 'none', border: 'none', color: '#ef4444', cursor: busy ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', opacity: busy === phone ? 0.4 : 1 }}>
                                                <Trash2 size={14} />
                                            </button>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    );
                })}
            </div>
        </div>
    );
};

// Price Levels: a percent off for the customers of some Customer Groups.
// Checkout fills it into the discount when the phone belongs to a customer
// in a linked group (a group is in one level at most).
const PriceLevelsSection: React.FC = () => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { priceLevels, addPriceLevel, removePriceLevel, setPriceLevelGroup, customerGroups } = useStore();
    const idBase = useId();
    const [name, setName] = useState('');
    const [pct, setPct] = useState('');
    const [busy, setBusy] = useState(false);
    const [tried, setTried] = useState(false);
    const fail = (err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error');
    const problem = priceLevelProblem(priceLevels, name, pct);
    const shownProblem = problem && (tried || (problem !== 'needName' && !(problem === 'badValue' && pct.trim() === ''))) ? problem : null;
    const nameBad = shownProblem === 'needName' || shownProblem === 'duplicate';
    const valueBad = shownProblem === 'badValue' || shownProblem === 'pctOver100';
    const run = async (work: () => Promise<void>) => {
        if (busy) return;
        setBusy(true);
        try { await work(); } catch (err) { fail(err); } finally { setBusy(false); }
    };
    const add = () => {
        if (problem) { setTried(true); return; }
        void run(async () => { await addPriceLevel(name.trim(), Number(pct)); setName(''); setPct(''); setTried(false); });
    };
    const enterAdds = (e: React.KeyboardEvent) => { if (e.key === 'Enter') add(); };
    // Which level each group is on now (a group is on one level at most).
    const levelOfGroup = (g: string) => priceLevels.find(l => l.groups.some(x => x.trim().toLowerCase() === g.trim().toLowerCase()))?.name;
    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div>
                <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t('ui.admin.salesSetup.sections.priceLevels')}</div>
                <div style={helpStyle}>{t('ui.admin.salesSetup.priceLevel.help')}</div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px', alignItems: 'end' }}>
                <div>
                    <label htmlFor={idBase + '-name'} style={labelStyle}>{t('ui.admin.salesSetup.priceLevel.name')}</label>
                    <input id={idBase + '-name'} className="setup-field" value={name} maxLength={40} placeholder={t('ui.admin.salesSetup.priceLevel.namePlaceholder')}
                        onChange={e => setName(e.target.value)} onKeyDown={enterAdds} aria-invalid={nameBad} aria-describedby={nameBad ? idBase + '-err' : undefined} style={inputStyle} />
                </div>
                <div>
                    <label htmlFor={idBase + '-pct'} style={labelStyle}>{t('ui.admin.salesSetup.priceLevel.pct')}</label>
                    <input id={idBase + '-pct'} className="setup-field" type="number" min="0" max="100" step="0.01" inputMode="decimal" value={pct} placeholder="10"
                        onChange={e => setPct(e.target.value)} onKeyDown={enterAdds} aria-invalid={valueBad} aria-describedby={valueBad ? idBase + '-err' : undefined} style={inputStyle} />
                </div>
                <button onClick={add} disabled={busy} aria-disabled={!!problem} className="primary-button"
                    style={{ padding: '9px 14px', borderRadius: '9px', border: 'none', background: 'var(--color-primary)', color: 'white', fontSize: '13px', fontWeight: 700, cursor: problem || busy ? 'not-allowed' : 'pointer', opacity: problem || busy ? 0.6 : 1 }}>
                    {t('ui.admin.salesSetup.priceLevel.add')}
                </button>
            </div>
            {shownProblem && <div id={idBase + '-err'} role="alert" style={{ fontSize: '12px', color: '#DC2626' }}>{t(`ui.admin.salesSetup.priceLevel.${shownProblem}`)}</div>}
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {priceLevels.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{t('ui.admin.salesSetup.noneYet')}</div>
                ) : priceLevels.map((l, i) => (
                    <div key={l.name} style={{ padding: '10px 14px', borderTop: i ? '1px solid var(--color-border)' : 'none', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                            <span style={{ fontSize: '13px', color: 'var(--color-text-main)' }}>
                                <b>{l.name}</b> <span style={{ color: 'var(--color-text-secondary)' }}>· {fill(t('ui.admin.salesSetup.priceLevel.off'), { pct: priceLevelPctLabel(l) })}</span>
                            </span>
                            <button onClick={() => void run(() => removePriceLevel(l.name))} disabled={busy} title={fill(t('ui.admin.salesSetup.removeItem'), { name: l.name })} aria-label={fill(t('ui.admin.salesSetup.removeItem'), { name: l.name })}
                                style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', display: 'flex', alignItems: 'center' }}>
                                <Trash2 size={15} />
                            </button>
                        </div>
                        {customerGroups.length === 0 ? (
                            <div style={{ ...helpStyle, marginTop: 0 }}>{t('ui.admin.salesSetup.priceLevel.noGroups')}</div>
                        ) : (
                            <div role="group" aria-label={fill(t('ui.admin.salesSetup.priceLevel.groupsOf'), { name: l.name })} style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                                {customerGroups.map(g => {
                                    const owner = levelOfGroup(g);
                                    const on = owner === l.name;
                                    const title = on ? t('ui.admin.salesSetup.priceLevel.unlink') : owner ? fill(t('ui.admin.salesSetup.priceLevel.moveFrom'), { level: owner }) : t('ui.admin.salesSetup.priceLevel.link');
                                    return (
                                        <button key={g} type="button" aria-pressed={on} disabled={busy} title={title}
                                            onClick={() => void run(() => setPriceLevelGroup(l.name, g, !on))}
                                            style={{
                                                padding: '4px 10px', borderRadius: '999px', fontSize: '12px', cursor: busy ? 'not-allowed' : 'pointer',
                                                border: `1px solid ${on ? 'var(--color-primary)' : 'var(--color-border)'}`,
                                                background: on ? 'var(--color-primary)' : 'var(--color-surface)',
                                                color: on ? 'white' : owner ? 'var(--color-text-secondary)' : 'var(--color-text-main)', fontWeight: on ? 600 : 500,
                                            }}>
                                            {g}{owner && !on ? ` (${owner})` : ''}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
};

// Discounts: presets offered as quick picks next to Checkout's discount
// field (app_config discountPresets). A pick fills the USD discount — a
// percent of the items' price, or a fixed amount — and stays editable.
const DiscountsSection: React.FC = () => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { discountPresets, addDiscountPreset, removeDiscountPreset } = useStore();
    const idBase = useId();
    const [name, setName] = useState('');
    const [type, setType] = useState<'pct' | 'usd'>('pct');
    const [value, setValue] = useState('');
    const [busy, setBusy] = useState(false);
    // An add was tried: an empty name or value is then an error, not "still typing".
    const [tried, setTried] = useState(false);
    const fail = (err: unknown) => showToast(fill(t('ui.admin.salesSetup.saveFailed'), { error: (err as Error)?.message || t('ui.admin.salesSetup.unknownError') }), 'error');
    const problem = discountPresetProblem(discountPresets, name, type, value);
    const shownProblem = problem && (tried || (problem !== 'needName' && !(problem === 'badValue' && value.trim() === ''))) ? problem : null;
    const nameBad = shownProblem === 'needName' || shownProblem === 'duplicate';
    const valueBad = shownProblem === 'badValue' || shownProblem === 'pctOver100';
    const add = async () => {
        if (busy) return;
        if (problem) { setTried(true); return; }
        setBusy(true);
        try {
            await addDiscountPreset({ name: name.trim(), type, value: Number(value) });
            setName(''); setValue(''); setTried(false);
        } catch (err) { fail(err); } finally { setBusy(false); }
    };
    const remove = async (n: string) => {
        if (busy) return;
        setBusy(true);
        try { await removeDiscountPreset(n); } catch (err) { fail(err); } finally { setBusy(false); }
    };
    const enterAdds = (e: React.KeyboardEvent) => { if (e.key === 'Enter') add(); };
    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div>
                <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t('ui.admin.salesSetup.sections.discounts')}</div>
                <div style={helpStyle}>{t('ui.admin.salesSetup.discount.help')}</div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))', gap: '8px', alignItems: 'end' }}>
                <div>
                    <label htmlFor={idBase + '-name'} style={labelStyle}>{t('ui.admin.salesSetup.discount.name')}</label>
                    <input id={idBase + '-name'} className="setup-field" value={name} maxLength={40} placeholder={t('ui.admin.salesSetup.discount.namePlaceholder')}
                        onChange={e => setName(e.target.value)} onKeyDown={enterAdds} aria-invalid={nameBad} aria-describedby={nameBad ? idBase + '-err' : undefined} style={inputStyle} />
                </div>
                <div>
                    <label htmlFor={idBase + '-type'} style={labelStyle}>{t('ui.admin.salesSetup.discount.type')}</label>
                    <select id={idBase + '-type'} className="setup-field" value={type} onChange={e => setType(e.target.value as 'pct' | 'usd')} style={{ ...inputStyle, cursor: 'pointer' }}>
                        <option value="pct">{t('ui.admin.salesSetup.discount.pct')}</option>
                        <option value="usd">{t('ui.admin.salesSetup.discount.usd')}</option>
                    </select>
                </div>
                <div>
                    <label htmlFor={idBase + '-value'} style={labelStyle}>{type === 'pct' ? t('ui.admin.salesSetup.discount.valuePct') : t('ui.admin.salesSetup.discount.valueUsd')}</label>
                    <input id={idBase + '-value'} className="setup-field" type="number" min="0" step="0.01" inputMode="decimal" value={value} placeholder={type === 'pct' ? '10' : '2.00'}
                        onChange={e => setValue(e.target.value)} onKeyDown={enterAdds} aria-invalid={valueBad} aria-describedby={valueBad ? idBase + '-err' : undefined} style={inputStyle} />
                </div>
                <button onClick={add} disabled={busy} aria-disabled={!!problem} className="primary-button"
                    style={{ padding: '9px 14px', borderRadius: '9px', border: 'none', background: 'var(--color-primary)', color: 'white', fontSize: '13px', fontWeight: 700, cursor: problem || busy ? 'not-allowed' : 'pointer', opacity: problem || busy ? 0.6 : 1 }}>
                    {t('ui.admin.salesSetup.discount.add')}
                </button>
            </div>
            {shownProblem && <div id={idBase + '-err'} role="alert" style={{ fontSize: '12px', color: '#DC2626' }}>{t(`ui.admin.salesSetup.discount.${shownProblem}`)}</div>}
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {discountPresets.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{t('ui.admin.salesSetup.noneYet')}</div>
                ) : discountPresets.map((p, i) => (
                    <div key={p.name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '10px 14px', borderTop: i ? '1px solid var(--color-border)' : 'none' }}>
                        <span style={{ fontSize: '13px', color: 'var(--color-text-main)' }}>
                            <b>{p.name}</b> <span style={{ color: 'var(--color-text-secondary)' }}>· {discountPresetValueLabel(p)}</span>
                        </span>
                        <button onClick={() => remove(p.name)} disabled={busy} title={fill(t('ui.admin.salesSetup.removeItem'), { name: p.name })} aria-label={fill(t('ui.admin.salesSetup.removeItem'), { name: p.name })}
                            style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', display: 'flex', alignItems: 'center' }}>
                            <Trash2 size={15} />
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
};

// Defaults › Not used yet: the designed fields nothing in retail reads. Each
// row says what the app does today, so no one types into a field that
// saves nothing. Wired up one by one as each gets a real consumer.
const NOT_USED_ROWS: { label: string; today: string }[] = [
    { label: 'vatRate', today: 'vat' },
    { label: 'paymentTermsDays', today: 'paymentTerms' },
    { label: 'defaultWarehouse', today: 'warehouse' },
    { label: 'holdsStock', today: 'holdsStock' },
    { label: 'documentNumbering', today: 'numbering' },
];
const NotUsedYet: React.FC = () => {
    const { t } = useLanguage();
    return (
        <section aria-labelledby="sales-setup-not-used" style={{ borderTop: '1px solid var(--color-border)', paddingTop: '14px' }}>
            <div id="sales-setup-not-used" style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t('ui.admin.salesSetup.notUsed.title')}</div>
            <div style={{ ...helpStyle, marginTop: '2px', marginBottom: '10px' }}>{t('ui.admin.salesSetup.notUsed.intro')}</div>
            <dl style={{ margin: 0, border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                {NOT_USED_ROWS.map((r, i) => (
                    <div key={r.label} style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 200px) 1fr', gap: '4px 14px', padding: '9px 14px', borderTop: i ? '1px solid var(--color-border)' : 'none', background: 'var(--color-bg)' }}>
                        <dt style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>{t(`ui.admin.salesSetup.${r.label}`)}</dt>
                        <dd style={{ margin: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>{t(`ui.admin.salesSetup.notUsed.${r.today}`)}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
};

// Sections with nothing in retail to connect to: a note, and a link where
// the wholesale side already has it (Wholesale Setup, opened on that tab).
const POINTER_SECTIONS = new Set<SectionKey>(['paymentTerms', 'openingBalances']);
const POINTER_LINKS: Partial<Record<SectionKey, string>> = {
    paymentTerms: '/wholesale/setup?tab=terms',
    openingBalances: '/wholesale/setup?tab=opening',
};
const PointerSection: React.FC<{ section: SectionKey }> = ({ section }) => {
    const { t } = useLanguage();
    const link = POINTER_LINKS[section];
    return (
        <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{t(`ui.admin.salesSetup.sections.${section}`)}</div>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>{t(`ui.admin.salesSetup.pointer.${section}`)}</p>
            {link && (
                <Link to={link} style={{ alignSelf: 'flex-start', padding: '9px 14px', borderRadius: '9px', background: 'var(--color-primary)', color: 'white', fontSize: '13px', fontWeight: 700, textDecoration: 'none' }}>
                    {t(`ui.admin.salesSetup.pointer.${section}Link`)}
                </Link>
            )}
        </div>
    );
};

const SalesSetupPage: React.FC = () => {
    const { setHeaderContent } = useHeader();
    const { t } = useLanguage();
    const {
        pages, shippingCompanies, addPage, removePage, addShippingCompany, removeShippingCompany, paymentMethods, addPaymentMethod, removePaymentMethod,
        salesmen, addSalesman, removeSalesman, customerCare, addCustomerCare, removeCustomerCare, users,
        rejectionReasons, addRejectionReason, removeRejectionReason,
        deliveryTypes, addDeliveryType, removeDeliveryType,
        sales,
    } = useStore();
    // What live orders actually carry, so removing an in-use name warns and
    // names orders use that the lists lost (e.g. a courier removed while its
    // orders still say it) can be offered back — those names are invisible
    // to the Orders filters until they are back in the list.
    const pageUse = React.useMemo(() => countNames(sales, s => s.customer?.page), [sales]);
    const courierUse = React.useMemo(() => countNames(sales, s => s.shipping?.company), [sales]);
    const salesmanUse = React.useMemo(() => countNames(sales, s => s.salesman), [sales]);
    const careUse = React.useMemo(() => countNames(sales, s => s.customerCare), [sales]);
    const pagesUnlisted = React.useMemo(() => unlistedOf(pageUse, pages), [pageUse, pages]);
    const couriersUnlisted = React.useMemo(() => unlistedOf(courierUse, shippingCompanies), [courierUse, shippingCompanies]);
    // The store's customerCare list also carries every user whose role is
    // Customer Care or Admin; those rows come from Users and cannot be
    // removed here (removing only edits the configured names).
    const careFromUsers = React.useMemo(() => new Set(users
        .filter(u => u.roleId === 'customer_care' || u.roleId === 'admin')
        .map(u => u.name)), [users]);
    const [section, setSection] = useState<SectionKey>('defaults');
    // Stable per-mount ids so every <label> is programmatically associated
    // with its control (htmlFor/id) — required for its accessible name,
    // independent of the checkbox's own wrapping-label association below.
    const idPrefix = useId();
    const fieldId = (name: string) => `${idPrefix}-${name}`;

    React.useEffect(() => {
        setHeaderContent({
            title: (
                <div style={{ marginBottom: '8px' }}>
                    <h1 style={{ fontSize: '20px', fontWeight: 'bold', marginBottom: '4px', color: 'var(--color-text-main)' }}>{t('nav.salesSetup')}</h1>
                    <p style={{ color: 'var(--color-text-muted)', fontSize: '13px' }}>{t('ui.admin.salesSetup.subtitle')}</p>
                </div>
            )
        });
        return () => setHeaderContent(null);
    }, [setHeaderContent, t]);

    const activeSection = SECTIONS.find(s => s.key === section)!;
    const sectionLabel = (key: SectionKey) => t(`ui.admin.salesSetup.sections.${key}`);

    return (
        <div className="acct-page" style={{ maxWidth: '100%', margin: '0 auto', background: 'var(--color-bg)', minHeight: 'var(--vh-full)', display: 'flex', gap: '20px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
            {/* Left-nav — same section family as Purchase Setup / Wholesale Setup,
                laid out as a sidebar (matching the mockup) rather than top pills. */}
            <nav style={{ ...cardStyle, width: '220px', flexShrink: 0, padding: '10px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {SECTIONS.map(({ key, icon: Icon }) => {
                    const active = section === key;
                    return (
                        <button
                            key={key}
                            onClick={() => setSection(key)}
                            aria-current={active ? 'page' : undefined}
                            className="setup-field"
                            style={{
                                display: 'flex', alignItems: 'center', gap: '10px',
                                padding: '9px 12px 9px 9px', borderRadius: '8px',
                                border: 'none', borderLeft: active ? '3px solid var(--color-primary)' : '3px solid transparent',
                                background: active ? 'var(--color-primary-light)' : 'transparent',
                                // text-main/text-secondary, not a blue tint on a blue-tinted
                                // background — var(--color-primary) on var(--color-primary-light)
                                // computes under 4.5:1 in light mode (and worse in dark mode's
                                // translucent variant); the left accent bar + bold weight already
                                // carry the "active" signal without relying on low-contrast color.
                                color: active ? 'var(--color-text-main)' : 'var(--color-text-secondary)',
                                fontSize: '13px', fontWeight: active ? 700 : 500, cursor: 'pointer', textAlign: 'left', width: '100%',
                            }}
                        >
                            <Icon size={16} />
                            <span>{sectionLabel(key)}</span>
                        </button>
                    );
                })}
            </nav>

            {/* ── Defaults: quotation validity and the designed-but-unwired list.
                The money side (deposit accounts, payment request) lives in
                its own Sales Payment section below. ── */}
            {section === 'defaults' && (
                <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <p style={{ margin: 0, fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                        {t('ui.admin.salesSetup.defaultsNote')}
                    </p>

                    <QuotationValidityDefault fieldId={fieldId} />

                    <NotUsedYet />
                </div>
            )}

            {/* ── Sales Payment: where a sale's money lands (default deposit
                accounts, USD + riel) and the payment request message. The
                methods customers pay by stay in Pay By, one click away. ── */}
            {section === 'salesPayment' && (
                <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <p style={{ margin: 0, fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                        {t('ui.admin.salesSetup.salesPaymentNote')}
                    </p>

                    <StatusAccountsBlock fieldId={fieldId} />

                    <DepositAccountDefaults fieldId={fieldId} />

                    <PaymentRequestDefault fieldId={fieldId} />

                    <div style={{ padding: '12px 14px', borderRadius: '10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                        {t('ui.admin.salesSetup.glNoteBefore')}<b style={{ color: 'var(--color-text-main)' }}>{t('nav.chartOfAccounts')}</b>{t('ui.admin.salesSetup.glNoteAfter')}
                    </div>

                    <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                        {t('ui.admin.salesSetup.salesPaymentPayByHint')}{' '}
                        <button type="button" onClick={() => setSection('payBy')}
                            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--color-primary)', fontSize: '12.5px', fontWeight: 600, textDecoration: 'underline' }}>
                            {t('ui.admin.salesSetup.sections.payBy')}
                        </button>
                    </div>
                </div>
            )}

            {/* ── Page Name / Shipping Company: real store-backed lists. ── */}
            {section === 'pageNames' && (
                <SetupListSection title={t('ui.admin.salesSetup.sections.pageNames')} placeholder={t('ui.admin.salesSetup.addPageName')} items={pages}
                    onAdd={addPage} onRemove={removePage} usage={pageUse} unlisted={pagesUnlisted} />
            )}
            {/* Shipping Company: the list, and under it which couriers' Get File
                books the COD receipt (a grid column, so each card's own flex
                sizing does not apply and they stack). */}
            {section === 'shippingCompanies' && (
                <div style={{ flex: '1 1 560px', maxWidth: '680px', display: 'grid', gap: '20px' }}>
                    <SetupListSection title={t('ui.admin.salesSetup.sections.shippingCompanies')} placeholder={t('ui.admin.salesSetup.addShippingCompany')} items={shippingCompanies}
                        onAdd={addShippingCompany} onRemove={removeShippingCompany}
                        help={t('ui.admin.salesSetup.courier.help')}
                        usage={courierUse} unlisted={couriersUnlisted}
                        renderRowExtra={company => <ShippingCompanyFields company={company} />} />
                    <CodGetFileSection />
                </div>
            )}

            {/* ── Pay By: the payment methods Checkout and the settle forms offer. ── */}
            {section === 'payBy' && (
                <div style={{ flex: '1 1 560px', maxWidth: '680px', display: 'grid', gap: '20px' }}>
                    <SetupListSection title={t('ui.admin.salesSetup.sections.payBy')} placeholder={t('ui.admin.salesSetup.addPayBy')} items={paymentMethods}
                        onAdd={addPaymentMethod} onRemove={removePaymentMethod} help={t('ui.admin.salesSetup.payByHelp')} />
                    <CodMethodsSection />
                </div>
            )}

            {/* ── Salesmen / Customer Care: the staff names Orders Management,
                Delivery and Payment Tracking and the staff reports offer. ── */}
            {section === 'salesmen' && (
                <SetupListSection title={t('ui.admin.salesSetup.sections.salesmen')} placeholder={t('ui.admin.salesSetup.addSalesman')} items={salesmen}
                    onAdd={addSalesman} onRemove={removeSalesman} help={t('ui.admin.salesSetup.salesmenHelp')} usage={salesmanUse} />
            )}
            {section === 'customerCare' && (
                <SetupListSection title={t('ui.admin.salesSetup.sections.customerCare')} placeholder={t('ui.admin.salesSetup.addCustomerCare')} items={customerCare}
                    onAdd={addCustomerCare} onRemove={removeCustomerCare} help={t('ui.admin.salesSetup.customerCareHelp')} usage={careUse}
                    lockedNote={name => careFromUsers.has(name) ? t('ui.admin.salesSetup.fromUsers') : null} />
            )}

            {/* ── Delivery Types: the list, and each courier's type (an order
                shows its courier's type). ── */}
            {section === 'deliveryTypes' && (
                <div style={{ flex: '1 1 560px', maxWidth: '680px', display: 'grid', gap: '20px' }}>
                    <SetupListSection title={t('ui.admin.salesSetup.sections.deliveryTypes')} placeholder={t('ui.admin.salesSetup.deliveryType.add')} items={deliveryTypes}
                        onAdd={addDeliveryType} onRemove={removeDeliveryType} help={t('ui.admin.salesSetup.deliveryType.help')} />
                    <CourierDeliveryTypes />
                </div>
            )}

            {/* ── Price Levels: a percent off for some Customer Groups. ── */}
            {section === 'priceLevels' && <PriceLevelsSection />}

            {/* ── Customer Groups: the list, and who is in each. ── */}
            {section === 'customerGroups' && <CustomerGroupsSection />}

            {/* ── Discounts: Checkout's quick-pick presets. ── */}
            {section === 'discounts' && <DiscountsSection />}

            {/* ── Rejection Reasons: offered when an order moves to Returned or
                Cancelled, and in the Orders "Reason" column. ── */}
            {section === 'rejectionReasons' && (
                <SetupListSection title={t('ui.admin.salesSetup.sections.rejectionReasons')} placeholder={t('ui.admin.salesSetup.addRejectionReason')} items={rejectionReasons}
                    onAdd={addRejectionReason} onRemove={removeRejectionReason} help={t('ui.admin.salesSetup.rejectionReasonsHelp')} />
            )}

            {/* ── Provinces: the shared address tree + Shipping Points per commune. ── */}
            {section === 'provinces' && <ProvincesSection />}

            {/* ── Payment Terms / Opening Balances / Price Levels / Customer
                Groups: nothing in retail uses them; say where they live. ── */}
            {POINTER_SECTIONS.has(section) && <PointerSection section={section} />}

            {/* ── Every other section: placeholder until its own data model
                exists. defaults and salesPayment have real blocks above —
                without the exclusion the "reserved" card rendered BESIDE
                the real Sales Payment content. ── */}
            {section !== 'defaults' && section !== 'salesPayment' && !LIST_SECTIONS.has(section) && !POINTER_SECTIONS.has(section) && (
                <div style={{ ...cardStyle, padding: '20px 22px', flex: '1 1 560px', maxWidth: '680px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    <div>
                        <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text-main)' }}>{sectionLabel(activeSection.key)}</div>
                    </div>
                    <div style={{
                        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px',
                        padding: '40px 18px', textAlign: 'center', borderRadius: '10px',
                        background: 'var(--color-bg)', border: '1px dashed var(--color-border)',
                    }}>
                        <activeSection.icon size={22} />
                        <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', maxWidth: '360px', lineHeight: 1.5 }}>
                            {fill(t('ui.admin.salesSetup.reserved'), { name: sectionLabel(activeSection.key) })}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SalesSetupPage;
