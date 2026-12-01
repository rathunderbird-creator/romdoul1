// Return goods from a RECEIVED purchase order to its supplier — the one
// modal both Account Payable and Procurement › Purchase Orders open. All the
// work happens server-side in one transaction (return_to_supplier,
// migrations/add_purchase_returns.sql): stock out (this PO's FIFO layers
// first), a Draft Dr Accounts Payable / Cr Inventory entry, and the PO's
// returned_amount. The caller passes its own useProcurement instance's
// returnToSupplier so the list it shows refreshes itself afterwards.
import React, { useEffect, useMemo, useState } from 'react';
import Modal from './Modal';
import { supabase } from '../lib/supabase';
import { useStore } from '../context/StoreContext';
import { useToast } from '../context/ToastContext';
import { useLanguage } from '../context/LanguageContext';
import { fill } from '../i18n/translate';
import { dayKeyFromDate } from '../utils/dateRange';
import { poOutstanding } from '../utils/poMoney';
import type { PurchaseOrder } from '../types';

const fmt = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n || 0);

interface PurchaseReturnModalProps {
    // null keeps the modal closed, the Modal-component convention.
    po: PurchaseOrder | null;
    onClose: () => void;
    supplierName?: string;
    returnToSupplier: (
        poId: string,
        lines: { product_id: string; quantity: number; unit_price?: number }[],
        opts?: { warehouseId?: string; date?: string; notes?: string; by?: string }
    ) => Promise<{ credit: number; cost: number; ledger: string }>;
}

const PurchaseReturnModal: React.FC<PurchaseReturnModalProps> = ({ po, onClose, supplierName, returnToSupplier }) => {
    const { t } = useLanguage();
    const { showToast } = useToast();
    const { currentUser, warehouses, defaultWarehouseId } = useStore();

    const [qty, setQty] = useState<Record<string, string>>({});
    const [price, setPrice] = useState<Record<string, string>>({});
    const [returnedBefore, setReturnedBefore] = useState<Record<string, number>>({});
    const [warehouseId, setWarehouseId] = useState('');
    const [date, setDate] = useState('');
    const [note, setNote] = useState('');
    const [saving, setSaving] = useState(false);

    // Fresh form per opened PO, plus what earlier returns of it already took
    // back per product. Before the migration the table is missing — the save
    // itself then names the file.
    useEffect(() => {
        if (!po) return;
        setQty({});
        setPrice({});
        setReturnedBefore({});
        setWarehouseId(defaultWarehouseId || warehouses[0]?.id || '');
        setDate(dayKeyFromDate(new Date()));
        setNote('');
        let stale = false;
        (async () => {
            try {
                const { data } = await supabase.from('purchase_returns')
                    .select('id, lines:purchase_return_lines(product_id, quantity)')
                    .eq('purchase_order_id', po.id);
                if (stale) return;
                const prev: Record<string, number> = {};
                for (const ret of data || []) {
                    for (const l of (ret as { lines?: { product_id: string; quantity: number }[] }).lines || []) {
                        prev[l.product_id] = (prev[l.product_id] || 0) + (Number(l.quantity) || 0);
                    }
                }
                setReturnedBefore(prev);
            } catch { /* table not there yet */ }
        })();
        return () => { stale = true; };
        // defaultWarehouseId/warehouses only seed the initial pick.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [po?.id]);

    // One row per product on the PO (a product can sit on several PO lines).
    const lines = useMemo(() => {
        if (!po) return [];
        const byProduct = new Map<string, { product_id: string; name: string; delivered: number; price: number; value: number }>();
        for (const it of po.items || []) {
            if (!it.product_id || (it.quantity || 0) <= 0) continue;
            const cur = byProduct.get(it.product_id) || { product_id: it.product_id, name: it.product?.name || it.product_id, delivered: 0, price: 0, value: 0 };
            cur.delivered += it.quantity || 0;
            cur.value += (it.quantity || 0) * (it.unit_price || 0);
            byProduct.set(it.product_id, cur);
        }
        return [...byProduct.values()].map(l => ({ ...l, price: l.delivered > 0 ? l.value / l.delivered : 0 }));
    }, [po]);

    const credit = useMemo(() => lines.reduce((s, l) => {
        const n = Math.floor(Number(qty[l.product_id]) || 0);
        if (n <= 0) return s;
        const p = price[l.product_id] === undefined || price[l.product_id] === '' ? l.price : Number(price[l.product_id]);
        return s + Math.round(n * (Number.isFinite(p) ? p : 0) * 100) / 100;
    }, 0), [lines, qty, price]);
    const owed = po ? Math.max(0, poOutstanding(po)) : 0;

    const submit = async () => {
        if (!po) return;
        const payload = lines
            .map(l => {
                const quantity = Math.floor(Number(qty[l.product_id]) || 0);
                const raw = price[l.product_id];
                const p = raw === undefined || raw === '' ? undefined : Number(raw);
                return { product_id: l.product_id, quantity, ...(p !== undefined && Number.isFinite(p) ? { unit_price: p } : {}) };
            })
            .filter(l => l.quantity > 0);
        if (payload.length === 0) { showToast(t('ui.accounting.ap.returnNothing'), 'error'); return; }
        if (credit > owed + 0.005) { showToast(t('ui.accounting.ap.returnExceedsOwed'), 'error'); return; }
        setSaving(true);
        try {
            await returnToSupplier(po.id, payload, {
                warehouseId: warehouseId || undefined,
                date: date || undefined,
                notes: note || undefined,
                by: currentUser?.name,
            });
            onClose();
        } catch {
            /* the hook already toasts */
        } finally {
            setSaving(false);
        }
    };

    const thStyle: React.CSSProperties = { padding: '8px 10px', textAlign: 'left', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.4px', whiteSpace: 'nowrap' };
    const labelStyle: React.CSSProperties = { display: 'block', marginBottom: '6px', fontSize: '13px', color: 'var(--color-text-secondary)' };

    return (
        <Modal isOpen={!!po} onClose={onClose} title={t('ui.accounting.ap.returnTitle')}>
            {po && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                        {supplierName || po.supplier?.name || t('ui.accounting.ap.unknownSupplier')} · {po.invoice_number || `PO-${po.id.slice(0, 8)}`}
                        <div style={{ marginTop: '4px', color: '#EF4444', fontWeight: 600 }}>{t('ui.accounting.common.balance')}: {fmt(owed)}</div>
                    </div>

                    <div style={{ border: '1px solid var(--color-border)', borderRadius: '10px', overflow: 'hidden' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                            <thead>
                                <tr style={{ background: 'var(--color-bg)' }}>
                                    <th style={thStyle}>{t('ui.accounting.ap.returnProduct')}</th>
                                    <th style={{ ...thStyle, textAlign: 'right' }}>{t('ui.accounting.ap.returnDelivered')}</th>
                                    <th style={{ ...thStyle, textAlign: 'right' }}>{t('ui.accounting.ap.returnQtyCol')}</th>
                                    <th style={{ ...thStyle, textAlign: 'right' }}>{t('ui.accounting.ap.returnPriceCol')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {lines.map(l => {
                                    const prev = returnedBefore[l.product_id] || 0;
                                    const max = Math.max(0, l.delivered - prev);
                                    return (
                                        <tr key={l.product_id} style={{ borderTop: '1px solid var(--color-border)' }}>
                                            <td className="d2-khmer" style={{ padding: '8px 10px' }}>
                                                {l.name}
                                                {prev > 0 && <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>{fill(t('ui.accounting.ap.returnedBefore'), { n: prev })}</div>}
                                            </td>
                                            <td style={{ padding: '8px 10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{l.delivered}</td>
                                            <td style={{ padding: '8px 10px', textAlign: 'right' }}>
                                                <input type="number" min={0} max={max} step={1} className="search-input"
                                                    style={{ width: '70px', textAlign: 'right' }}
                                                    value={qty[l.product_id] ?? ''}
                                                    placeholder="0"
                                                    onChange={e => setQty(q => ({ ...q, [l.product_id]: e.target.value }))} />
                                            </td>
                                            <td style={{ padding: '8px 10px', textAlign: 'right' }}>
                                                <input type="number" min={0} step="0.01" className="search-input"
                                                    style={{ width: '84px', textAlign: 'right' }}
                                                    value={price[l.product_id] ?? ''}
                                                    placeholder={l.price.toFixed(2)}
                                                    onChange={e => setPrice(pr => ({ ...pr, [l.product_id]: e.target.value }))} />
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>

                    <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        <div style={{ flex: '1 1 140px' }}>
                            <label style={labelStyle}>{t('ui.accounting.common.date')}</label>
                            <input type="date" className="search-input" style={{ width: '100%' }} value={date} onChange={e => setDate(e.target.value)} />
                        </div>
                        {warehouses.length > 0 && (
                            <div style={{ flex: '1 1 160px' }}>
                                <label style={labelStyle}>{t('ui.accounting.ap.returnWarehouse')}</label>
                                <select className="search-input d2-khmer" style={{ width: '100%' }} value={warehouseId} onChange={e => setWarehouseId(e.target.value)}>
                                    {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                                </select>
                            </div>
                        )}
                    </div>
                    <div>
                        <label style={labelStyle}>{t('ui.accounting.common.noteOptional')}</label>
                        <input type="text" className="search-input" style={{ width: '100%' }} value={note} onChange={e => setNote(e.target.value)} />
                    </div>

                    <div style={{ background: 'var(--color-bg)', borderRadius: '10px', padding: '10px 12px', fontSize: '13px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ color: 'var(--color-text-secondary)' }}>{t('ui.accounting.ap.returnCredit')}</span>
                        <span style={{ fontWeight: 700, color: credit > owed + 0.005 ? '#DC2626' : 'var(--color-text-main)', fontVariantNumeric: 'tabular-nums' }}>{fmt(credit)}</span>
                    </div>
                    {credit > owed + 0.005 && (
                        <div style={{ fontSize: '12px', color: '#DC2626' }}>{t('ui.accounting.ap.returnExceedsOwed')}</div>
                    )}
                    <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>{t('ui.accounting.ap.returnDraftNote')}</div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px' }}>
                        <button className="secondary-button" onClick={onClose}>{t('common.cancel')}</button>
                        <button className="primary-button" disabled={saving || credit <= 0 || credit > owed + 0.005} onClick={submit}>
                            {saving ? t('ui.accounting.common.saving') : t('ui.accounting.ap.returnBtn')}
                        </button>
                    </div>
                </div>
            )}
        </Modal>
    );
};

export default PurchaseReturnModal;
