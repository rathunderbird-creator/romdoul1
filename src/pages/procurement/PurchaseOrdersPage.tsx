import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Plus, FileText, CheckCircle2, Clock, FileSignature, AlertCircle, X, Search, Trash2, Edit, DollarSign, Package, ShoppingCart, AlertTriangle, ArrowUp, ArrowDown, ChevronsUpDown, PackageCheck, Eye, RefreshCw, ChevronLeft, ChevronRight, ChevronDown, Copy, FilterX, Check, Undo2 } from 'lucide-react';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useHeader } from '../../context/HeaderContext';
import { useStore } from '../../context/StoreContext';
import { useProcurement } from '../../hooks/useProcurement';
import { useToast } from '../../context/ToastContext';
import type { PurchaseOrderItem, PurchaseOrder } from '../../types';
import { useMobile } from '../../hooks/useMobile';
import { useAccounting } from '../../hooks/useAccounting';
import { MiniStatCard, MobileSearchBar, MobileFilterDrawer, MobileChipGroup, MobileMultiChipGroup, SwipeRow } from '../../components/MobileFilterKit';
import DateRangePicker from '../../components/DateRangePicker';
import PurchaseReturnModal from '../../components/PurchaseReturnModal';
import { dayKeyFromDate } from '../../utils/dateRange';
import { poReceiveMarker } from '../../utils/receivePurchaseOrder';
import { poOutstanding, poImpliedPaymentStatus } from '../../utils/poMoney';
import { supabase } from '../../lib/supabase';
import MoneyInput from '../../components/MoneyInput';
import CashBankOptions from '../../components/CashBankOptions';
import { useAccountCurrency, useMoneyField } from '../../hooks/useMoneyField';
import { accountCurrency, khrToUsd, usdToKhr } from '../../utils/currency';
import { useLanguage } from '../../context/LanguageContext';
import { fill } from '../../i18n/translate';

// Height of every control in the desktop filter toolbar, so the row lines up.
const FILTER_H = 34;

const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
};

const getStatusConfig = (status: string) => {
    switch (status) {
        case 'Draft': return { color: '#6b7280', bg: 'rgba(107, 114, 128, 0.1)', icon: FileSignature };
        case 'Sent': return { color: '#3b82f6', bg: 'rgba(59, 130, 246, 0.1)', icon: Clock };
        case 'Received': return { color: '#10b981', bg: 'rgba(16, 185, 129, 0.1)', icon: CheckCircle2 };
        case 'Cancelled': return { color: '#ef4444', bg: 'rgba(239, 68, 68, 0.1)', icon: AlertCircle };
        default: return { color: '#6b7280', bg: 'rgba(107, 114, 128, 0.1)', icon: FileText };
    }
};

const getPaymentConfig = (status: string) => {
    switch (status) {
        case 'Paid': return { color: '#10b981', bg: 'rgba(16, 185, 129, 0.08)' };
        case 'Partial': return { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.08)' };
        default: return { color: '#ef4444', bg: 'rgba(239, 68, 68, 0.08)' };
    }
};

// payment_due_date is a DATE: a PO is overdue only once its whole local due day has passed.
const isPOOverdue = (po: Pick<PurchaseOrder, 'payment_status' | 'payment_due_date'>): boolean =>
    po.payment_status !== 'Paid' && !!po.payment_due_date && String(po.payment_due_date).slice(0, 10) < dayKeyFromDate(new Date());

type StatusFilter = 'All' | 'Draft' | 'Sent' | 'Received' | 'Cancelled';
const PAYMENT_FILTER_OPTIONS = ['Unpaid', 'Partial', 'Paid'] as const;

const PurchaseOrdersPage = () => {
    const { setHeaderContent } = useHeader();
    const { products, receivePurchaseOrder, currentUser, addProduct, purchaseSettings, khrExchangeRate, warehouses, defaultWarehouseId } = useStore();
    // Receives from this page land in the default warehouse (Goods Receipts
    // has the explicit picker) so the goods are placed, not left Unassigned.
    const receiveWarehouse = defaultWarehouseId || warehouses[0]?.id || undefined;
    const { showToast } = useToast();
    const { purchaseOrders, suppliers, isLoading, fetchPurchaseOrders, fetchSuppliers, savePurchaseOrder, deletePurchaseOrder, recordSupplierPayment, deleteSupplierPayment, saveSupplier, returnToSupplier } = useProcurement();
    // Return goods to the supplier — the same shared modal Account Payable opens.
    const [returnPO, setReturnPO] = useState<PurchaseOrder | null>(null);
    const { accounts, fetchAccounts } = useAccounting();
    const { t } = useLanguage();
    const tp = useCallback((k: string) => t('ui.purchase.' + k), [t]);
    // Display labels for stored codes (the codes themselves stay as they are).
    const poStatusLabel = (s: string) => (['Draft', 'Sent', 'Received', 'Cancelled'].includes(s) ? tp('status.' + s) : s);
    const payStatusLabel = (s: string) => s === 'Paid' ? t('status.paid') : s === 'Partial' ? t('status.partial') : s === 'Unpaid' ? t('status.unpaid') : s;
    const methodLabel = (m: string) => m === 'Cash' ? tp('method.cash') : m === 'Bank Transfer' ? tp('method.bankTransfer') : m === 'On Credit' ? tp('method.onCredit') : m;

    useEffect(() => { fetchAccounts(); }, [fetchAccounts]);

    // Cash/bank ledger accounts for the "Paid from" select.
    const paymentAccounts = useMemo(
        () => accounts.filter(a => a.is_active && a.account_type === 'Asset' && /cash|bank/i.test(a.account_name)),
        [accounts]
    );
    const [receivingId, setReceivingId] = useState<string | null>(null);
    const receivingRef = useRef<Set<string>>(new Set());

    // View-details modal
    const [viewPO, setViewPO] = useState<any | null>(null);
    const [viewPayments, setViewPayments] = useState<any[]>([]);
    const [viewPaymentsLoading, setViewPaymentsLoading] = useState(false);

    // Copy a formatted text summary of the PO to the clipboard (for chat/Telegram).
    const handleCopyPO = async (po: any) => {
        const d = (v?: string) => (v ? new Date(v).toLocaleDateString('en-GB').replace(/\//g, '-') : '-');
        const paid = Number(po.amount_paid) || 0;
        const balance = poOutstanding(po);
        const lines: string[] = [
            '📦 Purchase Order',
            '',
            `#️⃣ PO No: PO-${po.id.substring(0, 8).toUpperCase()}`,
            `🏢 Supplier: ${po.supplier?.name || '-'}`,
        ];
        if (po.invoice_number) lines.push(`📄 Invoice: ${po.invoice_number}`);
        lines.push(`📅 Order Date: ${d(po.order_date)}`);
        if (po.expected_delivery_date) lines.push(`🚚 Expected: ${d(po.expected_delivery_date)}`);
        if (po.payment_due_date) lines.push(`⏰ Payment Due: ${d(po.payment_due_date)}`);
        lines.push('', '📦 Items:');
        for (const item of po.items || []) {
            lines.push(`- ${item.product?.name || 'Unknown'} x${item.quantity} (${formatCurrency(item.unit_price || 0)})`);
        }
        lines.push(
            '',
            `💰 Total: ${formatCurrency(po.total_amount || 0)}`,
            `💵 Paid: ${formatCurrency(paid)}`,
            `🔴 Balance: ${formatCurrency(balance)}`,
            `📊 Status: ${po.status} | Payment: ${po.payment_status || 'Unpaid'}`
        );
        if (po.notes) lines.push(`📝 Notes: ${po.notes}`);
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            showToast(tp('orders.toast.copied'), 'success');
        } catch {
            showToast(tp('orders.toast.copyFailed'), 'error');
        }
    };

    // Delete a payment from the View Details popup: reverts the PO balance and
    // removes the linked Expense transaction (handled inside deleteSupplierPayment).
    const handleDeleteViewPayment = async (p: any) => {
        if (!viewPO) return;
        if (!window.confirm(fill(tp('orders.confirmDeletePayment'), { amount: formatCurrency(Number(p.amount) || 0) }))) return;
        try {
            await deleteSupplierPayment(p.id);
            setViewPayments(prev => prev.filter(x => x.id !== p.id));
            // Keep the open popup's totals in sync without refetching.
            const newPaid = Math.max(0, (Number(viewPO.amount_paid) || 0) - Number(p.amount));
            const newStatus = poImpliedPaymentStatus({ ...viewPO, amount_paid: newPaid });
            setViewPO({ ...viewPO, amount_paid: newPaid, payment_status: newStatus });
        } catch { /* hook toasts */ }
    };

    const handleViewPO = async (po: any) => {
        setViewPO(po);
        setViewPayments([]);
        setViewPaymentsLoading(true);
        try {
            const { data } = await supabase
                .from('supplier_payments')
                .select('*')
                .eq('purchase_order_id', po.id)
                .order('payment_date', { ascending: false });
            setViewPayments(data || []);
        } finally {
            setViewPaymentsLoading(false);
        }
    };

    const [isModalOpen, setIsModalOpen] = useState(false);
    // Inline "Add Supplier" sub-modal inside the PO form: create a supplier
    // without leaving the order, then select it automatically.
    const EMPTY_NEW_SUPPLIER = { name: '', contact_name: '', phone: '', email: '', address: '', tax_id: '' };
    const [isAddSupplierOpen, setIsAddSupplierOpen] = useState(false);
    const [newSupplier, setNewSupplier] = useState(EMPTY_NEW_SUPPLIER);
    const [isSavingSupplier, setIsSavingSupplier] = useState(false);
    // Inline "create product" from a line item's dropdown: which line asked
    // for it (null = closed), the form values, and the saving flag.
    const EMPTY_NEW_PRODUCT = { name: '', model: '', category: '', purchase_cost: '', price: '' };
    const [addProductForLine, setAddProductForLine] = useState<number | null>(null);
    const [newProduct, setNewProduct] = useState(EMPTY_NEW_PRODUCT);
    const [isSavingProduct, setIsSavingProduct] = useState(false);
    const handleCreateProduct = async () => {
        if (addProductForLine === null) return;
        if (!newProduct.name.trim()) { showToast(tp('orders.toast.productNameRequired'), 'error'); return; }
        setIsSavingProduct(true);
        try {
            const created = await addProduct({
                name: newProduct.name.trim(),
                model: newProduct.model.trim(),
                category: newProduct.category.trim(),
                price: Number(newProduct.price) || 0,
                purchaseCost: Number(newProduct.purchase_cost) || 0,
                // Stock starts at 0 — it arrives when this PO is received.
                stock: 0,
                lowStockThreshold: 5,
                image: '',
                isActive: true,
                supplier: activeSuppliers.find(s => s.id === supplierId)?.name,
            });
            if (created) {
                const lineIndex = addProductForLine;
                setLines(prev => prev.map((l, i) => i === lineIndex
                    ? { ...l, product_id: created.id, unit_price: l.unit_price || created.purchaseCost || 0 }
                    : l));
                setAddProductForLine(null);
                setNewProduct(EMPTY_NEW_PRODUCT);
            }
        } finally { setIsSavingProduct(false); }
    };
    const handleCreateSupplier = async () => {
        if (!newSupplier.name.trim()) { showToast(tp('orders.toast.supplierNameRequired'), 'error'); return; }
        setIsSavingSupplier(true);
        try {
            const created = await saveSupplier({ ...newSupplier, name: newSupplier.name.trim(), is_active: true });
            if (created?.id) setSupplierId(created.id);
            setIsAddSupplierOpen(false);
            setNewSupplier(EMPTY_NEW_SUPPLIER);
        } catch { /* the hook already showed the error toast */ }
        finally { setIsSavingSupplier(false); }
    };
    const [searchQuery, setSearchQuery] = useState('');
    const isMobile = useMobile();
    // Mobile: filters live in a right-side drawer (same pattern as Orders).
    const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('All');
    // Filter by supplier name ('All' = every supplier).
    // Multi-select: empty = all suppliers.
    const [supplierFilter, setSupplierFilter] = useState<string[]>([]);
    const [isSupplierOpen, setIsSupplierOpen] = useState(false);
    const supplierMenuRef = useClickOutside<HTMLDivElement>(() => setIsSupplierOpen(false));
    const toggleSupplierFilter = (name: string) =>
        setSupplierFilter(prev => prev.includes(name) ? prev.filter(n => n !== name) : [...prev, name]);
    // Multi-select: empty = all payments.
    const [paymentFilter, setPaymentFilter] = useState<string[]>([]);
    const [dateRange, setDateRange] = useState<{ start: string; end: string }>({ start: '', end: '' });
    const [dueRange, setDueRange] = useState<{ start: string; end: string }>({ start: '', end: '' });
    const togglePaymentFilter = (v: string) =>
        setPaymentFilter(prev => prev.includes(v) ? prev.filter(x => x !== v) : [...prev, v]);

    // Form state
    const [editingPOId, setEditingPOId] = useState<string | null>(null);
    const [supplierId, setSupplierId] = useState('');
    const [orderDate, setOrderDate] = useState(() => new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString().split('T')[0]);
    const [expectedDeliveryDate, setExpectedDeliveryDate] = useState('');
    const [invoiceNumber, setInvoiceNumber] = useState('');
    const [paymentDueDate, setPaymentDueDate] = useState('');
    const [status, setStatus] = useState<'Draft' | 'Sent' | 'Received' | 'Cancelled'>('Draft');
    // The status the edited PO had when the form opened (null for a new PO). A
    // received PO keeps its status, products and quantities: its goods are in
    // stock and its purchase is in the books.
    const [openedStatus, setOpenedStatus] = useState<PurchaseOrder['status'] | null>(null);
    // Whether a Received PO's goods actually reached stock. One marked Received
    // without them (an opening balance, or one saved Received before receiving
    // went through stock) stays editable, as before. Saving it never adds stock:
    // its goods may have been restocked by hand, so that is a decision for a
    // person, not a side effect of a save.
    const [openedStockArrived, setOpenedStockArrived] = useState(true);
    const openedCheckRef = useRef(0);
    const linesLocked = openedStatus === 'Received' && openedStockArrived;
    const [isSavingPO, setIsSavingPO] = useState(false);
    const savingPORef = useRef(false);
    const [notes, setNotes] = useState('');
    const [lines, setLines] = useState<Partial<PurchaseOrderItem>[]>([
        { product_id: '', quantity: 1, unit_price: 0 }
    ]);
    
    // Payment Modal State
    const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
    const [payingPOId, setPayingPOId] = useState('');
    const [payingSupplierId, setPayingSupplierId] = useState('');
    const [payingPORemaining, setPayingPORemaining] = useState<number>(0);
    const [paymentMethod, setPaymentMethod] = useState('Bank Transfer');
    const [payingAccountId, setPayingAccountId] = useState('');
    // The payment amount, USD or riel (coupled to "Paid from"); above the
    // PO's balance it warns (likely riel typed as dollars).
    const payField = useMoneyField({ shopRate: khrExchangeRate, maxPlausibleUsd: payingPORemaining > 0 ? payingPORemaining : null });
    const payCoupling = useAccountCurrency(payField, paymentAccounts, payingAccountId, setPayingAccountId);
    const payRate = Number(payField.rate) > 0 ? Number(payField.rate) : payField.shopRate;
    // Riel within 3 cents of the whole balance pays exactly the balance.
    const paymentAmount = payField.currency === 'KHR' && payingPORemaining > 0 && Math.abs(khrToUsd(payField.typed, payRate) - payingPORemaining) <= 0.03
        ? payingPORemaining : payField.usd;
    const setPaymentAmount = (usd: number) => payField.setAmount(String(payField.currency === 'KHR' ? usdToKhr(usd, payRate) : usd));
    const [paymentDate, setPaymentDate] = useState(() => new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString().split('T')[0]);
    const [paymentNotes, setPaymentNotes] = useState('');

    useEffect(() => {
        setHeaderContent({
            title: (
                <div style={{ marginBottom: '8px' }}>
                    <h1 style={{ fontSize: '15px', fontWeight: 'bold', marginBottom: '2px' }}>{tp('orders.title')}</h1>
                    <p style={{ color: 'var(--color-text-secondary)', fontSize: '12px' }}>{tp('orders.subtitle')}</p>
                </div>
            )
        });
        return () => setHeaderContent(null);
    }, [setHeaderContent, tp]);

    useEffect(() => {
        fetchPurchaseOrders();
        fetchSuppliers();
    }, [fetchPurchaseOrders, fetchSuppliers]);

    const activeSuppliers = useMemo(() => suppliers.filter(s => s.is_active), [suppliers]);

    // Summary stats
    const summaryStats = useMemo(() => {
        const totalPOs = purchaseOrders.length;
        const totalValue = purchaseOrders.reduce((sum, po) => sum + (po.total_amount || 0), 0);
        const totalPaid = purchaseOrders.reduce((sum, po) => sum + (po.amount_paid || 0), 0);
        const unpaidCount = purchaseOrders.filter(po => po.payment_status !== 'Paid').length;
        const overdueCount = purchaseOrders.filter(isPOOverdue).length;
        return { totalPOs, totalValue, totalPaid, outstanding: totalValue - totalPaid, unpaidCount, overdueCount };
    }, [purchaseOrders]);

    // Status counts for filter tabs
    const statusCounts = useMemo(() => {
        const counts: Record<string, number> = { All: purchaseOrders.length, Draft: 0, Sent: 0, Received: 0, Cancelled: 0 };
        purchaseOrders.forEach(po => { if (counts[po.status] !== undefined) counts[po.status]++; });
        return counts;
    }, [purchaseOrders]);

    const handleOpenModal = () => {
        setEditingPOId(null);
        setSupplierId('');
        const todayLocal = new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000);
        setOrderDate(todayLocal.toISOString().split('T')[0]);
        setExpectedDeliveryDate('');
        setInvoiceNumber('');
        // Purchase Setup's default payment terms prefill the due date.
        const termsDays = Number(purchaseSettings.paymentTermsDays);
        if (termsDays > 0) {
            const due = new Date(todayLocal);
            due.setDate(due.getDate() + Math.round(termsDays));
            setPaymentDueDate(due.toISOString().split('T')[0]);
        } else {
            setPaymentDueDate('');
        }
        setStatus('Draft');
        setOpenedStatus(null);
        setOpenedStockArrived(true);
        setNotes('');
        setLines([{ product_id: '', quantity: 1, unit_price: 0 }]);
        setIsModalOpen(true);
    };

    const handleEditPO = (po: any) => {
        setEditingPOId(po.id);
        setSupplierId(po.supplier_id);
        setOrderDate(po.order_date ? po.order_date.split('T')[0] : '');
        setExpectedDeliveryDate(po.expected_delivery_date ? po.expected_delivery_date.split('T')[0] : '');
        setInvoiceNumber(po.invoice_number || '');
        setPaymentDueDate(po.payment_due_date ? po.payment_due_date.split('T')[0] : '');
        setStatus(po.status || 'Draft');
        setOpenedStatus(po.status || 'Draft');
        setOpenedStockArrived(true);
        // Only the newest form's check may set the lock: a slow answer for a PO
        // opened earlier must not unlock the one open now.
        const check = ++openedCheckRef.current;
        if (po.status === 'Received') {
            supabase.from('restocks').select('id').like('note', `%${poReceiveMarker(po.id)}%`).limit(1)
                .then(({ data, error }) => { if (!error && check === openedCheckRef.current) setOpenedStockArrived(!!data && data.length > 0); });
        }
        setNotes(po.notes || '');
        if (po.items && po.items.length > 0) {
            setLines(po.items.map((i: any) => ({
                product_id: i.product_id,
                quantity: i.quantity,
                unit_price: i.unit_price
            })));
        } else {
            setLines([{ product_id: '', quantity: 1, unit_price: 0 }]);
        }
        setIsModalOpen(true);
    };

    const handleDeletePO = async (id: string) => {
        if (window.confirm(tp('orders.confirmDelete'))) {
            try {
                await deletePurchaseOrder(id);
            } catch {
                // deletePurchaseOrder already told the user why.
            }
        }
    };

    // Receive a PO straight from the table — the same dialog Goods Receipts'
    // New Receipt shows (confirm the order, pick the warehouse the goods land
    // in, default warehouse preselected) instead of a bare window.confirm.
    const [receivePO, setReceivePO] = useState<PurchaseOrder | null>(null);
    const [receiveIntoId, setReceiveIntoId] = useState('');
    const handleReceivePO = (po: any) => {
        setReceiveIntoId(defaultWarehouseId || warehouses[0]?.id || '');
        setReceivePO(po);
    };
    const confirmReceivePO = async () => {
        const po = receivePO;
        if (!po || receivingRef.current.has(po.id)) return;
        receivingRef.current.add(po.id);
        setReceivingId(po.id);
        try {
            // One transaction: adds only what hasn't arrived yet, marks the PO
            // Received and books the purchase — or, on failure, changes nothing.
            const notices = await receivePurchaseOrder(po.id, { warehouseId: receiveIntoId || undefined });
            showToast(fill(tp('orders.toast.receivedRef'), { ref: `PO-${po.id.substring(0, 8).toUpperCase()}` }), 'success');
            for (const n of notices) showToast(n, 'info');
            setReceivePO(null);
            fetchPurchaseOrders(true);
        } catch (error: any) {
            showToast(tp('orders.toast.receiveError') + (error?.message || ''), 'error');
        } finally {
            receivingRef.current.delete(po.id);
            setReceivingId(null);
        }
    };

    const addLine = () => {
        setLines([...lines, { product_id: '', quantity: 1, unit_price: 0 }]);
    };

    const removeLine = (index: number) => {
        setLines(lines.filter((_, i) => i !== index));
    };

    const updateLine = (index: number, field: keyof PurchaseOrderItem, value: any) => {
        const newLines = [...lines];
        newLines[index] = { ...newLines[index], [field]: value };
        if (field === 'product_id' && newLines[index].unit_price === 0) {
            const product = products.find(p => p.id === value);
            if (product) {
                newLines[index].unit_price = product.purchaseCost || 0;
            }
        }
        setLines(newLines);
    };

    const totalAmount = lines.reduce((sum, line) => sum + ((line.quantity || 0) * (line.unit_price || 0)), 0);
    const isFormValid = supplierId && lines.every(l => l.product_id && l.quantity && l.quantity > 0);

    const handleSave = async () => {
        if (!isFormValid || savingPORef.current) return;
        // Choosing Received here receives the goods, the same as the Receive
        // button: the PO is saved, its items are added to stock, and only then is
        // it marked Received (which books the purchase). Saving Received alone
        // used to book the purchase while stock never changed.
        const receivingNow = status === 'Received' && openedStatus !== 'Received';
        if (receivingNow && !window.confirm(tp('orders.confirmSaveReceived'))) return;
        savingPORef.current = true;
        setIsSavingPO(true);
        const base = {
            supplier_id: supplierId,
            order_date: orderDate,
            expected_delivery_date: expectedDeliveryDate || undefined,
            invoice_number: invoiceNumber || undefined,
            payment_due_date: paymentDueDate || undefined,
            total_amount: totalAmount,
            notes: notes || undefined
        };
        try {
            const firstStatus = receivingNow ? (openedStatus || 'Draft') : status;
            const savedId = await savePurchaseOrder(
                { ...base, id: editingPOId || undefined, status: firstStatus },
                lines,
                { quiet: receivingNow }
            );
            if (receivingNow && savedId) {
                // The order now exists: if a later step fails and the user saves
                // again, that must continue this order, not create a second one.
                setEditingPOId(savedId);
                setOpenedStatus(firstStatus);
                // A cancelled order saved as Received is received too, as
                // before (the list's Receive button isn't shown for it).
                const reopenCancelled = firstStatus === 'Cancelled';
                try {
                    // Adds the goods, marks it Received and books the purchase,
                    // in one transaction (nothing changes if it fails).
                    const notices = await receivePurchaseOrder(savedId, { reopenCancelled, warehouseId: receiveWarehouse });
                    showToast(tp('orders.toast.received'), 'success');
                    for (const n of notices) showToast(n, 'info');
                } catch (error) {
                    showToast(tp('orders.toast.receiveAfterSaveFailed') + (error instanceof Error ? error.message : String(error))
                        + (reopenCancelled ? tp('orders.toast.retryReopen') : tp('orders.toast.retryReceive')), 'error');
                    setIsModalOpen(false);
                    return;
                } finally {
                    fetchPurchaseOrders(true);
                }
            }
            setIsModalOpen(false);
        } catch (error) {
            // Error handled in hook
        } finally {
            savingPORef.current = false;
            setIsSavingPO(false);
        }
    };

    const handleOpenPaymentModal = (po: any) => {
        setPayingPOId(po.id);
        setPayingSupplierId(po.supplier_id);
        const remaining = poOutstanding(po);
        setPayingPORemaining(remaining > 0 ? remaining : 0);
        setPaymentMethod('Bank Transfer');
        setPaymentDate(new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString().split('T')[0]);
        setPaymentNotes('');
        // Purchase Setup's default payment account prefills "Paid from".
        const def = purchaseSettings.defaultPaymentAccountId;
        const id = def && paymentAccounts.some(a => a.id === def) ? def : '';
        setPayingAccountId(id);
        // A riel default account opens in riel.
        const inRiel = accountCurrency(paymentAccounts.find(a => a.id === id)) === 'KHR';
        const due = remaining > 0 ? remaining : 0;
        payField.reset(inRiel ? { amount: due ? usdToKhr(due, payField.shopRate) : '', currency: 'KHR' } : { amount: due, currency: 'USD' });
        setIsPaymentModalOpen(true);
    };

    const handleSavePayment = async () => {
        if (!paymentAmount || payField.rateInvalid) return;
        // Guard (FIN-1): never book a payment on a PO that is not Received —
        // the DB function record_supplier_payments debits A/P only when the
        // PO's receive entry exists, otherwise it books the amount as purchase
        // EXPENSE, and the later receive then books Dr Inventory for the full
        // total again, double-counting the cost. Same refusal (and reason) as
        // the Accounts Payable page; the row's status can have changed since
        // the modal opened, so this re-checks the live row.
        const payingPO = purchaseOrders.find(po => po.id === payingPOId);
        if (!payingPO || payingPO.status !== 'Received') {
            showToast(tp('orders.toast.notReceived'), 'error');
            return;
        }
        // "Paid from" is required whenever cash/bank accounts exist to pick.
        if (paymentAccounts.length > 0 && !payingAccountId) {
            showToast(tp('orders.toast.chooseAccount'), 'error');
            return;
        }
        if (!payField.confirmIfSuspicious()) return;
        try {
            const acc = paymentAccounts.find(a => a.id === payingAccountId);
            await recordSupplierPayment(payingPOId, payingSupplierId, Number(paymentAmount), paymentMethod, paymentNotes, paymentDate, currentUser?.name, payingAccountId || undefined, acc?.account_name, payField.meta);
            setIsPaymentModalOpen(false);
        } catch (error) {
            // Error handled in hook
        }
    };

    // Filter Logic
    const filteredPOs = useMemo(() => {
        return purchaseOrders.filter(po => {
            // Status filter
            if (statusFilter !== 'All' && po.status !== statusFilter) return false;
            // Supplier filter (multi-select by name — the table shows names too)
            if (supplierFilter.length > 0 && !supplierFilter.includes(po.supplier?.name || '')) return false;
            // Payment filter
            if (paymentFilter.length > 0 && !paymentFilter.includes(po.payment_status || 'Unpaid')) return false;
            // Order-date range
            if (dateRange.start || dateRange.end) {
                const d = String(po.order_date || '').slice(0, 10);
                if (dateRange.start && d < dateRange.start) return false;
                if (dateRange.end && d > dateRange.end) return false;
            }
            // Payment-due-date range
            if (dueRange.start || dueRange.end) {
                const d = String(po.payment_due_date || '').slice(0, 10);
                if (dueRange.start && d < dueRange.start) return false;
                if (dueRange.end && d > dueRange.end) return false;
            }
            // Search
            if (searchQuery.trim()) {
                const q = searchQuery.toLowerCase();
                return po.id.toLowerCase().includes(q) || 
                       po.supplier?.name?.toLowerCase().includes(q) ||
                       (po.invoice_number || '').toLowerCase().includes(q);
            }
            return true;
        });
    }, [purchaseOrders, searchQuery, statusFilter, supplierFilter, paymentFilter, dateRange, dueRange]);

    // Footer sums cover every FILTERED row (all pages), matching the Orders table.
    const footerTotals = useMemo(() => ({
        total: filteredPOs.reduce((s, po) => s + (po.total_amount || 0), 0),
        balance: filteredPOs.reduce((s, po) => s + poOutstanding(po), 0),
    }), [filteredPOs]);

    const thStyle: React.CSSProperties = { padding: '8px 12px', fontWeight: 600, fontSize: '12px', color: 'var(--color-text-secondary)', borderBottom: '1px solid var(--color-border)', textTransform: 'uppercase', letterSpacing: '0.5px' };

    // --- Sorting ---
    type SortKey = 'po' | 'supplier' | 'order_date' | 'expected' | 'invoice' | 'due_date' | 'payment_date' | 'items' | 'total' | 'balance' | 'status' | 'payment';

    // Latest actual payment on a PO (from supplier_payments), or null.
    const lastPaymentDate = (po: PurchaseOrder): string | null => {
        const ds = (po.payments || []).map(p => String(p.payment_date || '').slice(0, 10)).filter(Boolean).sort();
        return ds.length ? ds[ds.length - 1] : null;
    };
    const [sortConfig, setSortConfig] = useState<{ key: SortKey; direction: 'asc' | 'desc' } | null>(null);

    const handleSort = (key: SortKey) => {
        setSortConfig(prev =>
            prev?.key === key
                ? (prev.direction === 'asc' ? { key, direction: 'desc' } : null) // third click clears
                : { key, direction: 'asc' }
        );
    };

    // Values to compare per column. Dates become timestamps and money/counts stay
    // numeric so they sort by magnitude rather than as text ("$9" before "$10").
    const sortValue = (po: PurchaseOrder, key: SortKey): string | number => {
        switch (key) {
            case 'po': return po.id.toLowerCase();
            case 'supplier': return (po.supplier?.name || '').toLowerCase();
            case 'order_date': return new Date(po.order_date).getTime() || 0;
            case 'expected': return po.expected_delivery_date ? new Date(po.expected_delivery_date).getTime() : 0;
            case 'invoice': return (po.invoice_number || '').toLowerCase();
            case 'due_date': return po.payment_due_date ? new Date(po.payment_due_date).getTime() : 0;
            case 'payment_date': { const d = lastPaymentDate(po); return d ? new Date(d).getTime() : 0; }
            case 'items': return po.items?.length || 0;
            case 'total': return po.total_amount || 0;
            case 'balance': return poOutstanding(po);
            case 'status': return (po.status || '').toLowerCase();
            case 'payment': return (po.payment_status || 'Unpaid').toLowerCase();
            default: return '';
        }
    };

    const sortedPOs = useMemo(() => {
        if (!sortConfig) return filteredPOs;
        const dir = sortConfig.direction === 'asc' ? 1 : -1;
        // Copy first — sort mutates, and filteredPOs is memoised upstream.
        return [...filteredPOs].sort((a, b) => {
            const av = sortValue(a, sortConfig.key);
            const bv = sortValue(b, sortConfig.key);
            if (av === bv) return 0;
            return (av < bv ? -1 : 1) * dir;
        });
    }, [filteredPOs, sortConfig]);

    // --- Pagination ---
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(() => Number(localStorage.getItem('po_itemsPerPage')) || 100);
    useEffect(() => { setCurrentPage(1); }, [searchQuery, statusFilter, supplierFilter, paymentFilter, itemsPerPage]);
    useEffect(() => { localStorage.setItem('po_itemsPerPage', String(itemsPerPage)); }, [itemsPerPage]);
    const totalPages = Math.max(1, Math.ceil(sortedPOs.length / itemsPerPage));
    const safePage = Math.min(currentPage, totalPages);
    const paginatedPOs = sortedPOs.slice((safePage - 1) * itemsPerPage, safePage * itemsPerPage);

    // --- Column resizing ---
    const PO_COLUMNS: Array<{ key: SortKey | 'actions'; label: string; align: 'left' | 'center' | 'right'; width: number; sortable: boolean }> = [
        { key: 'po', label: tp('orders.col.po'), align: 'left', width: 130, sortable: true },
        { key: 'supplier', label: tp('col.supplier'), align: 'left', width: 160, sortable: true },
        { key: 'order_date', label: tp('col.date'), align: 'left', width: 110, sortable: true },
        { key: 'expected', label: tp('orders.col.expected'), align: 'left', width: 110, sortable: true },
        { key: 'invoice', label: tp('orders.col.invoice'), align: 'left', width: 130, sortable: true },
        { key: 'due_date', label: tp('orders.col.dueDate'), align: 'left', width: 110, sortable: true },
        { key: 'payment_date', label: tp('orders.col.paymentDate'), align: 'left', width: 115, sortable: true },
        { key: 'items', label: tp('orders.col.items'), align: 'center', width: 80, sortable: true },
        { key: 'total', label: tp('col.total'), align: 'right', width: 110, sortable: true },
        { key: 'balance', label: tp('orders.col.balance'), align: 'right', width: 110, sortable: true },
        { key: 'status', label: tp('col.status'), align: 'center', width: 120, sortable: true },
        { key: 'payment', label: tp('orders.col.payment'), align: 'center', width: 140, sortable: true },
        { key: 'actions', label: t('common.actions'), align: 'center', width: 120, sortable: false },
    ];

    const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
        const defaults = Object.fromEntries(PO_COLUMNS.map(c => [c.key, c.width]));
        try {
            const saved = localStorage.getItem('po-col-widths');
            // Merge over the defaults so newly added columns get a width too.
            if (saved) return { ...defaults, ...JSON.parse(saved) };
        } catch { /* ignore malformed value */ }
        return defaults;
    });

    // Drag state lives in a ref: it changes on every mousemove and must not re-render.
    const resizingRef = useRef<{ key: string; startX: number; startWidth: number } | null>(null);

    const handleResizeStart = (e: React.MouseEvent, key: string) => {
        e.preventDefault();
        e.stopPropagation(); // don't trigger the header's sort click
        resizingRef.current = { key, startX: e.clientX, startWidth: colWidths[key] ?? 120 };

        const onMove = (ev: MouseEvent) => {
            const r = resizingRef.current;
            if (!r) return;
            const next = Math.max(60, r.startWidth + (ev.clientX - r.startX));
            setColWidths(prev => ({ ...prev, [r.key]: next }));
        };
        const onUp = () => {
            resizingRef.current = null;
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            setColWidths(prev => {
                try { localStorage.setItem('po-col-widths', JSON.stringify(prev)); } catch { /* quota */ }
                return prev;
            });
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    };

    const activeFilterCount = (statusFilter !== 'All' ? 1 : 0) + (supplierFilter.length > 0 ? 1 : 0) + (paymentFilter.length > 0 ? 1 : 0) + ((dateRange.start || dateRange.end) ? 1 : 0) + ((dueRange.start || dueRange.end) ? 1 : 0);
    // Clear resets the search too (the badge count above only covers the drawer's filters).
    const hasActiveFilters = !!searchQuery || activeFilterCount > 0;
    const clearFilters = () => { setSearchQuery(''); setStatusFilter('All'); setSupplierFilter([]); setPaymentFilter([]); setDateRange({ start: '', end: '' }); setDueRange({ start: '', end: '' }); };

    return (
        <div className="page-container fade-in">
            {/* Summary Stats — mobile: four compact cards on one row */}
            {isMobile ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px', marginBottom: '12px' }}>
                    <MiniStatCard icon={ShoppingCart} gradient="linear-gradient(135deg, #6366f1, #8b5cf6)" label={tp('orders.stats.pos')} value={String(summaryStats.totalPOs)} />
                    <MiniStatCard icon={Package} gradient="linear-gradient(135deg, #3b82f6, #60a5fa)" label={tp('orders.stats.value')} value={formatCurrency(summaryStats.totalValue)} />
                    <MiniStatCard icon={DollarSign} gradient="linear-gradient(135deg, #ef4444, #f87171)" label={tp('orders.stats.outstanding')} value={formatCurrency(summaryStats.outstanding)} valueColor={summaryStats.outstanding > 0 ? '#ef4444' : '#10b981'} />
                    <MiniStatCard icon={AlertTriangle} gradient="linear-gradient(135deg, #f59e0b, #fbbf24)" label={tp('orders.stats.overdue')} value={String(summaryStats.overdueCount)} valueColor={summaryStats.overdueCount > 0 ? '#ef4444' : undefined} />
                </div>
            ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '16px', marginBottom: '24px' }}>
                <div className="glass-panel" style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '16px 20px' }}>
                    <div style={{ width: '42px', height: '42px', borderRadius: '12px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', flexShrink: 0 }}>
                        <ShoppingCart size={20} />
                    </div>
                    <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>{tp('orders.stats.totalPos')}</div>
                        <div style={{ fontSize: '22px', fontWeight: 700 }}>{summaryStats.totalPOs}</div>
                    </div>
                </div>
                <div className="glass-panel" style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '16px 20px' }}>
                    <div style={{ width: '42px', height: '42px', borderRadius: '12px', background: 'linear-gradient(135deg, #3b82f6, #60a5fa)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', flexShrink: 0 }}>
                        <Package size={20} />
                    </div>
                    <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>{tp('orders.stats.totalValue')}</div>
                        <div style={{ fontSize: '22px', fontWeight: 700 }}>{formatCurrency(summaryStats.totalValue)}</div>
                    </div>
                </div>
                <div className="glass-panel" style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '16px 20px' }}>
                    <div style={{ width: '42px', height: '42px', borderRadius: '12px', background: 'linear-gradient(135deg, #ef4444, #f87171)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', flexShrink: 0 }}>
                        <DollarSign size={20} />
                    </div>
                    <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>{tp('orders.stats.outstanding')}</div>
                        <div style={{ fontSize: '22px', fontWeight: 700, color: summaryStats.outstanding > 0 ? '#ef4444' : '#10b981' }}>{formatCurrency(summaryStats.outstanding)}</div>
                    </div>
                </div>
                <div className="glass-panel" style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '16px 20px' }}>
                    <div style={{ width: '42px', height: '42px', borderRadius: '12px', background: 'linear-gradient(135deg, #f59e0b, #fbbf24)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', flexShrink: 0 }}>
                        <AlertTriangle size={20} />
                    </div>
                    <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>{tp('orders.stats.overdue')}</div>
                        <div style={{ fontSize: '22px', fontWeight: 700, color: summaryStats.overdueCount > 0 ? '#ef4444' : 'var(--color-text)' }}>{summaryStats.overdueCount}</div>
                    </div>
                </div>
            </div>
            )}

            {/* Mobile: slim search/filter bar + right-side drawer */}
            {isMobile && (
                <>
                    <MobileSearchBar
                        searchValue={searchQuery}
                        onSearchChange={setSearchQuery}
                        placeholder={tp('orders.searchPlaceholder')}
                        activeCount={activeFilterCount}
                        onOpenFilter={() => setIsFilterDrawerOpen(true)}
                        onAdd={handleOpenModal}
                    />
                    <MobileFilterDrawer
                        isOpen={isFilterDrawerOpen}
                        onClose={() => setIsFilterDrawerOpen(false)}
                        onClear={clearFilters}
                        searchValue={searchQuery}
                        onSearchChange={setSearchQuery}
                        searchPlaceholder={tp('orders.searchPlaceholder')}
                        onRefresh={() => { fetchPurchaseOrders(); fetchSuppliers(); }}
                        isRefreshing={isLoading}
                    >
                        <MobileChipGroup
                            title={tp('col.status')}
                            options={(['All', 'Draft', 'Sent', 'Received', 'Cancelled'] as StatusFilter[]).map(v => ({ value: v, label: v === 'All' ? t('common.all') : poStatusLabel(v), count: statusCounts[v] || 0 }))}
                            selected={statusFilter}
                            onSelect={(v) => setStatusFilter(v as StatusFilter)}
                        />
                        <MobileMultiChipGroup
                            title={tp('orders.col.payment')}
                            options={PAYMENT_FILTER_OPTIONS.map(v => ({ value: v, label: payStatusLabel(v) }))}
                            selected={paymentFilter}
                            onToggle={togglePaymentFilter}
                        />
                        <MobileMultiChipGroup
                            title={tp('col.supplier')}
                            options={suppliers.map(s => ({ value: s.name }))}
                            selected={supplierFilter}
                            onToggle={toggleSupplierFilter}
                        />
                        <div>
                            <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.4px', marginBottom: '8px' }}>{tp('orders.orderDate')}</div>
                            <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '2px' }}>
                                <DateRangePicker value={dateRange} onChange={setDateRange} />
                            </div>
                        </div>
                        <div>
                            <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.4px', marginBottom: '8px' }}>{tp('orders.paymentDateDue')}</div>
                            <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '2px' }}>
                                <DateRangePicker value={dueRange} onChange={setDueRange} />
                            </div>
                        </div>
                    </MobileFilterDrawer>
                </>
            )}

            {/* Toolbar (desktop) */}
            {!isMobile && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    {/* Status filter tabs */}
                    <div style={{ display: 'flex', height: `${FILTER_H}px`, boxSizing: 'border-box', background: 'var(--color-surface)', borderRadius: '10px', border: '1px solid var(--color-border)', overflow: 'hidden' }}>
                        {(['All', 'Draft', 'Sent', 'Received', 'Cancelled'] as StatusFilter[]).map(tab => (
                            <button
                                key={tab}
                                onClick={() => setStatusFilter(tab)}
                                style={{
                                    padding: '7px 14px',
                                    border: 'none',
                                    background: statusFilter === tab ? 'var(--color-primary)' : 'transparent',
                                    color: statusFilter === tab ? 'white' : 'var(--color-text-secondary)',
                                    fontWeight: 600,
                                    fontSize: '12px',
                                    cursor: 'pointer',
                                    transition: 'all 0.2s ease',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                }}
                            >
                                {tab === 'All' ? t('common.all') : poStatusLabel(tab)}
                                <span style={{
                                    background: statusFilter === tab ? 'rgba(255,255,255,0.25)' : 'var(--color-bg)',
                                    padding: '1px 7px',
                                    borderRadius: '12px',
                                    fontSize: '10px',
                                    fontWeight: 700,
                                }}>{statusCounts[tab] || 0}</span>
                            </button>
                        ))}
                    </div>

                    {/* Payment filter — multi-select toggles (none selected = all) */}
                    <div style={{ display: 'flex', height: `${FILTER_H}px`, boxSizing: 'border-box', background: 'var(--color-surface)', borderRadius: '10px', border: '1px solid var(--color-border)', overflow: 'hidden' }}>
                        {PAYMENT_FILTER_OPTIONS.map(opt => {
                            const active = paymentFilter.includes(opt);
                            return (
                                <button
                                    key={opt}
                                    onClick={() => togglePaymentFilter(opt)}
                                    title={tp('orders.paymentToggleTitle')}
                                    style={{
                                        padding: '7px 14px', border: 'none',
                                        background: active ? 'var(--color-primary)' : 'transparent',
                                        color: active ? 'white' : 'var(--color-text-secondary)',
                                        fontWeight: 600, fontSize: '12px', cursor: 'pointer', transition: 'all 0.2s ease',
                                    }}
                                >
                                    {payStatusLabel(opt)}
                                </button>
                            );
                        })}
                    </div>

                    {/* Supplier filter — multi-select dropdown (none ticked = all) */}
                    <div ref={supplierMenuRef} style={{ position: 'relative' }}>
                        <button
                            onClick={() => setIsSupplierOpen(o => !o)}
                            title={tp('orders.supplierFilterTitle')}
                            style={{
                                display: 'flex', alignItems: 'center', gap: '6px',
                                height: `${FILTER_H}px`, boxSizing: 'border-box',
                                padding: '0 12px', borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                background: supplierFilter.length > 0 ? 'var(--color-primary)' : 'var(--color-surface)',
                                color: supplierFilter.length > 0 ? 'white' : 'var(--color-text-secondary)',
                                fontWeight: 600, fontSize: '12px', cursor: 'pointer', maxWidth: '220px', whiteSpace: 'nowrap',
                            }}
                        >
                            <span className="d2-khmer" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {supplierFilter.length === 0 ? tp('orders.allSuppliers')
                                    : supplierFilter.length === 1 ? supplierFilter[0]
                                    : fill(tp('orders.nSuppliers'), { n: supplierFilter.length })}
                            </span>
                            <ChevronDown size={14} style={{ flexShrink: 0, transform: isSupplierOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
                        </button>
                        {isSupplierOpen && (
                            <div style={{
                                position: 'absolute', top: '100%', left: 0, marginTop: '4px', zIndex: 60,
                                background: 'var(--color-surface)', border: '1px solid var(--color-border)',
                                borderRadius: '10px', boxShadow: '0 8px 24px rgba(0,0,0,0.12)',
                                minWidth: '230px', maxHeight: '300px', overflowY: 'auto', padding: '6px',
                            }}>
                                <button
                                    onClick={() => setSupplierFilter([])}
                                    style={{
                                        display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
                                        padding: '8px 10px', borderRadius: '8px', border: 'none', textAlign: 'left',
                                        background: supplierFilter.length === 0 ? 'var(--color-primary-light)' : 'transparent',
                                        color: supplierFilter.length === 0 ? 'var(--color-primary)' : 'var(--color-text-main)',
                                        fontSize: '13px', fontWeight: 600, cursor: 'pointer',
                                    }}
                                >
                                    {supplierFilter.length === 0 ? <Check size={14} /> : <span style={{ width: 14 }} />}
                                    {tp('orders.allSuppliers')}
                                </button>
                                {suppliers.map(s => {
                                    const checked = supplierFilter.includes(s.name);
                                    return (
                                        <label
                                            key={s.id}
                                            style={{
                                                display: 'flex', alignItems: 'center', gap: '8px',
                                                padding: '8px 10px', borderRadius: '8px', cursor: 'pointer',
                                                fontSize: '13px', color: 'var(--color-text-main)',
                                                background: checked ? 'var(--color-primary-light)' : 'transparent',
                                            }}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={() => toggleSupplierFilter(s.name)}
                                                style={{ accentColor: 'var(--color-primary)', cursor: 'pointer', flexShrink: 0 }}
                                            />
                                            <span className="d2-khmer" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    {/* Order-date and payment-due-date ranges */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', height: `${FILTER_H}px`, boxSizing: 'border-box', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '0 2px 0 10px' }}>
                        <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.4px' }}>{tp('orders.orderRange')}</span>
                        <DateRangePicker value={dateRange} onChange={setDateRange} height={FILTER_H - 6} />
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', height: `${FILTER_H}px`, boxSizing: 'border-box', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '0 2px 0 10px' }}>
                        <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.4px' }}>{tp('orders.col.payment')}</span>
                        <DateRangePicker value={dueRange} onChange={setDueRange} height={FILTER_H - 6} />
                    </div>

                    {/* Clear every filter (status, payment, supplier, search) */}
                    <button
                        onClick={clearFilters}
                        disabled={!hasActiveFilters}
                        title={hasActiveFilters ? tp('orders.clearAll') : tp('orders.noFilters')}
                        style={{
                            display: 'flex', alignItems: 'center', gap: '6px',
                            height: `${FILTER_H}px`, boxSizing: 'border-box',
                            padding: '0 12px', borderRadius: '10px', fontSize: '12px', fontWeight: 600,
                            cursor: hasActiveFilters ? 'pointer' : 'default',
                            color: hasActiveFilters ? '#EF4444' : 'var(--color-text-muted)',
                            background: hasActiveFilters ? 'rgba(239, 68, 68, 0.08)' : 'var(--color-surface)',
                            border: `1px solid ${hasActiveFilters ? 'rgba(239, 68, 68, 0.3)' : 'var(--color-border)'}`,
                            opacity: hasActiveFilters ? 1 : 0.6,
                            transition: 'all 0.2s ease', whiteSpace: 'nowrap',
                        }}
                    >
                        <FilterX size={15} /> {tp('common.clear')}
                    </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <div style={{ position: 'relative', width: '260px' }}>
                        <Search size={16} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)' }} />
                        <input 
                            type="text" 
                            className="input-field"
                            placeholder={tp('orders.searchPlaceholder')}
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            style={{ width: '100%', height: `${FILTER_H}px`, boxSizing: 'border-box', padding: '0 10px 0 36px', borderRadius: '10px', border: '1px solid var(--color-border)', fontSize: '13px' }}
                        />
                    </div>
                    <button
                        className="secondary-button"
                        onClick={() => { fetchPurchaseOrders(); fetchSuppliers(); }}
                        title={tp('common.refresh')}
                        style={{ padding: '9px 12px', borderRadius: '10px' }}
                    >
                        <RefreshCw size={16} style={isLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                    </button>
                    <button
                        className="primary-button"
                        onClick={handleOpenModal}
                        style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 20px', borderRadius: '10px', fontWeight: 600, boxShadow: 'var(--shadow-sm)', whiteSpace: 'nowrap' }}
                    >
                        <Plus size={18} /> {tp('orders.newPo')}
                    </button>
                </div>
            </div>
            )}

            {/* Table */}
            {isLoading ? (
                <div style={{ textAlign: 'center', padding: '60px', color: 'var(--color-text-secondary)' }}>
                    <div className="loader" style={{ margin: '0 auto 16px', width: '32px', height: '32px' }}></div>
                    {tp('orders.loading')}
                </div>
            ) : filteredPOs.length === 0 ? (
                <div className="glass-panel" style={{ textAlign: 'center', padding: '60px', borderRadius: '16px' }}>
                    <FileText size={48} color="var(--color-text-muted)" style={{ margin: '0 auto 16px', opacity: 0.5 }} />
                    <h3 style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '8px' }}>{tp('orders.empty')}</h3>
                    <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                        {hasActiveFilters ? tp('common.tryFilters') : tp('orders.emptyHint')}
                    </p>
                </div>
            ) : isMobile ? (
                // Mobile: inbox-style rows (like Orders Management) — tap for details.
                <div className="glass-panel" style={{ borderRadius: '16px', padding: 0, overflow: 'hidden' }}>
                    {paginatedPOs.map(po => {
                        const statusCfg = getStatusConfig(po.status);
                        const payCfg = getPaymentConfig(po.payment_status || 'Unpaid');
                        const isOverdue = isPOOverdue(po);
                        const balance = poOutstanding(po);
                        return (
                            <SwipeRow
                                key={po.id}
                                // handleViewPO (not setViewPO) so the tap fetches THIS
                                // PO's payment history instead of showing the last one's.
                                onClick={() => handleViewPO(po)}
                                style={{ borderBottom: '1px solid var(--color-border)' }}
                                actions={[
                                    { icon: Eye, label: tp('common.view'), color: '#6366F1', onClick: () => handleViewPO(po) },
                                    { icon: Copy, label: tp('orders.copy'), color: '#6B7280', onClick: () => handleCopyPO(po) },
                                    { icon: Edit, label: t('common.edit'), color: '#2563EB', onClick: () => handleEditPO(po) },
                                    ...(po.status === 'Received'
                                        ? [{ icon: Undo2, label: t('ui.accounting.ap.returnBtn'), color: '#D97706', onClick: () => setReturnPO(po) }]
                                        : []),
                                ]}
                            >
                            <div
                                style={{ padding: '10px 12px 10px 14px', borderLeft: `4px solid ${statusCfg.color}` }}
                            >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ fontWeight: 700, fontSize: '13px', color: 'var(--color-text)' }}>
                                        {po.invoice_number || `PO-${po.id.substring(0, 8).toUpperCase()}`}
                                    </span>
                                    <span style={{ fontSize: '14px', fontWeight: 800, color: 'var(--color-text)', fontVariantNumeric: 'tabular-nums' }}>
                                        {formatCurrency(po.total_amount)}
                                    </span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginTop: '2px' }}>
                                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                        {po.supplier?.name || '—'} · {new Date(po.order_date).toLocaleDateString('en-GB').replace(/\//g, '-')}
                                    </span>
                                    {balance > 0.005 && (
                                        <span style={{ fontSize: '12px', fontWeight: 700, color: '#ef4444', flexShrink: 0 }}>
                                            {fill(tp('orders.owe'), { amount: formatCurrency(balance) })}
                                        </span>
                                    )}
                                </div>
                                <div style={{ display: 'flex', gap: '4px', marginTop: '6px', flexWrap: 'wrap' }}>
                                    <span style={{ padding: '2px 9px', borderRadius: '10px', fontSize: '10px', fontWeight: 700, background: statusCfg.bg, color: statusCfg.color }}>{poStatusLabel(po.status)}</span>
                                    <span style={{ padding: '2px 9px', borderRadius: '10px', fontSize: '10px', fontWeight: 700, background: payCfg.bg, color: payCfg.color }}>{payStatusLabel(po.payment_status || 'Unpaid')}</span>
                                    {isOverdue && <span style={{ padding: '2px 9px', borderRadius: '10px', fontSize: '10px', fontWeight: 700, background: 'rgba(239,68,68,0.12)', color: '#ef4444' }}>{tp('orders.overdueBadge')}</span>}
                                </div>
                            </div>
                            </SwipeRow>
                        );
                    })}
                </div>
            ) : (
                <div className="glass-panel" style={{ borderRadius: '16px', padding: '0' }}>
                    {/* Vertical scroll cap makes the sticky header/footer stick to
                        THIS container while long lists scroll under them. */}
                    <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(var(--vh-full) - 240px)' }}>
                    {/* data-resize="own": this table has its own column resize (handleResizeStart),
                        so the global resizable-tables grips stay off it. */}
                    <table data-resize="own" className="spreadsheet-table" style={{ width: '100%', borderCollapse: 'collapse', border: 'none' }}>
                        <thead>
                            <tr style={{ backgroundColor: 'rgba(0,0,0,0.02)' }}>
                                {PO_COLUMNS.map(col => {
                                    const isSorted = sortConfig?.key === col.key;
                                    const width = colWidths[col.key] ?? col.width;
                                    return (
                                        <th
                                            key={col.key}
                                            onClick={col.sortable ? () => handleSort(col.key as SortKey) : undefined}
                                            title={col.sortable ? tp('orders.sortTitle') : undefined}
                                            style={{
                                                ...thStyle,
                                                textAlign: col.align,
                                                width: `${width}px`,
                                                minWidth: `${width}px`,
                                                // Sticky header: stays visible while the list
                                                // scrolls. Solid background + inset shadow so
                                                // rows never show through (borderBottom detaches
                                                // under border-collapse when stuck).
                                                position: 'sticky',
                                                top: 0,
                                                zIndex: 10,
                                                background: 'var(--color-surface)',
                                                boxShadow: 'inset 0 -1px 0 var(--color-border)',
                                                cursor: col.sortable ? 'pointer' : 'default',
                                                userSelect: 'none',
                                                color: isSorted ? 'var(--color-primary)' : thStyle.color,
                                            }}
                                        >
                                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', verticalAlign: 'middle' }}>
                                                {col.label}
                                                {col.sortable && (
                                                    isSorted
                                                        ? (sortConfig!.direction === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />)
                                                        : <ChevronsUpDown size={13} style={{ opacity: 0.25 }} />
                                                )}
                                            </span>
                                            {/* Grab handle straddling the column edge. mousedown stops
                                                propagation so starting a drag doesn't also sort. */}
                                            <span
                                                onMouseDown={(e) => handleResizeStart(e, col.key)}
                                                onClick={(e) => e.stopPropagation()}
                                                style={{
                                                    position: 'absolute', top: 0, right: 0, bottom: 0,
                                                    width: '8px', transform: 'translateX(50%)',
                                                    cursor: 'col-resize', zIndex: 2,
                                                }}
                                            />
                                        </th>
                                    );
                                })}
                                {/* Filler: takes whatever width is left on a wide screen,
                                    so the sized columns keep exactly their widths (without
                                    it the browser spreads the spare width over every
                                    column, and dragging one moved the others). */}
                                <th aria-hidden style={{ padding: 0, position: 'sticky', top: 0, zIndex: 10, background: 'var(--color-surface)', boxShadow: 'inset 0 -1px 0 var(--color-border)' }} />
                            </tr>
                        </thead>
                        <tbody>
                            {paginatedPOs.map((po, idx) => {
                                const statusCfg = getStatusConfig(po.status);
                                const payCfg = getPaymentConfig(po.payment_status || 'Unpaid');
                                const isOverdue = isPOOverdue(po);
                                const paidPercent = po.total_amount > 0 ? Math.min(100, Math.round(((po.amount_paid || 0) / po.total_amount) * 100)) : 0;
                                return (
                                    <tr key={po.id} style={{ borderBottom: '1px solid var(--color-border)', transition: 'background-color 0.2s ease', background: idx % 2 === 1 ? 'rgba(0,0,0,0.015)' : undefined }} className="hover-highlight">
                                        <td style={{ padding: '8px 12px', fontSize: '13px', fontWeight: 700, color: 'var(--color-text)' }}>
                                            PO-{po.id.substring(0, 8).toUpperCase()}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', fontWeight: 500, color: 'var(--color-text)' }}>
                                            {po.supplier?.name || '—'}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                                            {new Date(po.order_date).toLocaleDateString('en-GB').replace(/\//g, '-')}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                                            {po.expected_delivery_date ? new Date(po.expected_delivery_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', color: po.invoice_number ? 'var(--color-text)' : 'var(--color-text-muted)', fontWeight: po.invoice_number ? 500 : 400 }}>
                                            {po.invoice_number || '—'}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px' }}>
                                            {po.payment_due_date ? (
                                                <span style={{ color: isOverdue ? '#ef4444' : 'var(--color-text-secondary)', fontWeight: isOverdue ? 600 : 400 }}>
                                                    {new Date(po.payment_due_date).toLocaleDateString('en-GB').replace(/\//g, '-')}
                                                    {isOverdue && <span style={{ fontSize: '10px', marginLeft: '4px' }}>⚠</span>}
                                                </span>
                                            ) : '—'}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                                            {(() => { const d = lastPaymentDate(po); return d ? new Date(d).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'; })()}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '13px', textAlign: 'center', fontWeight: 600, color: 'var(--color-text)' }}>
                                            {po.items?.reduce((sum: number, i: any) => sum + i.quantity, 0) || 0}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '14px', fontWeight: 700, color: 'var(--color-text)', textAlign: 'right' }}>
                                            {formatCurrency(po.total_amount)}
                                        </td>
                                        <td style={{ padding: '8px 12px', fontSize: '14px', fontWeight: 700, textAlign: 'right', color: poOutstanding(po) > 0.005 ? '#ef4444' : '#10b981' }}>
                                            {formatCurrency(poOutstanding(po))}
                                        </td>
                                        <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                            <span style={{ 
                                                display: 'inline-block', padding: '3px 10px', borderRadius: '20px', 
                                                fontSize: '11px', fontWeight: 700, textTransform: 'uppercase',
                                                backgroundColor: statusCfg.bg, color: statusCfg.color,
                                            }}>
                                                {poStatusLabel(po.status)}
                                            </span>
                                        </td>
                                        <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                            <div>
                                                <span style={{ 
                                                    display: 'inline-block', padding: '3px 10px', borderRadius: '20px', 
                                                    fontSize: '11px', fontWeight: 700, textTransform: 'uppercase',
                                                    backgroundColor: payCfg.bg, color: payCfg.color,
                                                }}>
                                                    {payStatusLabel(po.payment_status || 'Unpaid')}
                                                </span>
                                                {paidPercent > 0 && paidPercent < 100 && (
                                                    <div style={{ marginTop: '6px' }}>
                                                        <div style={{ width: '60px', height: '4px', borderRadius: '2px', background: 'var(--color-border)', margin: '0 auto', overflow: 'hidden' }}>
                                                            <div style={{ width: `${paidPercent}%`, height: '100%', background: '#f59e0b', borderRadius: '2px' }} />
                                                        </div>
                                                        <div style={{ fontSize: '10px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>{paidPercent}%</div>
                                                    </div>
                                                )}
                                            </div>
                                        </td>
                                        <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                            <div style={{ display: 'flex', gap: '4px', justifyContent: 'center' }}>
                                                <button
                                                    onClick={() => handleViewPO(po)}
                                                    style={{ background: 'rgba(99,102,241,0.08)', border: 'none', cursor: 'pointer', color: '#6366f1', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                    title={tp('orders.viewDetails')}
                                                >
                                                    <Eye size={15} />
                                                </button>
                                                <button
                                                    onClick={() => handleCopyPO(po)}
                                                    style={{ background: 'rgba(107,114,128,0.08)', border: 'none', cursor: 'pointer', color: '#6b7280', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                    title={tp('orders.copyDetails')}
                                                >
                                                    <Copy size={15} />
                                                </button>
                                                {po.status !== 'Received' && po.status !== 'Cancelled' && (
                                                    <button
                                                        onClick={() => handleReceivePO(po)}
                                                        disabled={receivingId === po.id}
                                                        style={{ background: 'rgba(16,185,129,0.12)', border: 'none', cursor: receivingId === po.id ? 'not-allowed' : 'pointer', color: '#059669', padding: '6px', borderRadius: '6px', transition: 'all 0.2s', opacity: receivingId === po.id ? 0.6 : 1 }}
                                                        title={receivingId === po.id ? tp('common.receiving') : tp('orders.receiveIntoStock')}
                                                    >
                                                        {receivingId === po.id
                                                            ? <RefreshCw size={15} style={{ animation: 'spin 1s linear infinite' }} />
                                                            : <PackageCheck size={15} />}
                                                    </button>
                                                )}
                                                {/* Rule (FIN-1): payments are only offered on RECEIVED POs — paying a
                                                    Draft/Sent PO would book the cost as expense now and Dr Inventory
                                                    again at receive (see the guard in handleSavePayment). */}
                                                {po.status === 'Received' && po.payment_status !== 'Paid' && (
                                                    <button
                                                        onClick={() => handleOpenPaymentModal(po)}
                                                        style={{ background: 'rgba(16,185,129,0.08)', border: 'none', cursor: 'pointer', color: '#10b981', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                        title={tp('orders.recordPayment')}
                                                    >
                                                        <DollarSign size={15} />
                                                    </button>
                                                )}
                                                {po.status === 'Received' && (
                                                    <button
                                                        onClick={() => setReturnPO(po)}
                                                        style={{ background: 'rgba(217,119,6,0.08)', border: 'none', cursor: 'pointer', color: '#d97706', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                        title={t('ui.accounting.ap.returnTitle')}
                                                    >
                                                        <Undo2 size={15} />
                                                    </button>
                                                )}
                                                <button 
                                                    onClick={() => handleEditPO(po)}
                                                    style={{ background: 'rgba(59,130,246,0.08)', border: 'none', cursor: 'pointer', color: '#3b82f6', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                    title={t('common.edit')}
                                                >
                                                    <Edit size={15} />
                                                </button>
                                                <button 
                                                    onClick={() => handleDeletePO(po.id)}
                                                    style={{ background: 'rgba(239,68,68,0.08)', border: 'none', cursor: 'pointer', color: '#ef4444', padding: '6px', borderRadius: '6px', transition: 'all 0.2s' }}
                                                    title={t('common.delete')}
                                                >
                                                    <Trash2 size={15} />
                                                </button>
                                            </div>
                                        </td>
                                        <td aria-hidden style={{ padding: 0 }} />
                                    </tr>
                                );
                            })}
                        </tbody>
                        <tfoot>
                            <tr>
                                {PO_COLUMNS.map(col => {
                                    const base: React.CSSProperties = {
                                        padding: '8px 12px',
                                        fontSize: '13px',
                                        fontWeight: 700,
                                        textAlign: col.align,
                                        background: 'var(--color-bg)',
                                        // Sticky footer mirrors the header; the shadow draws
                                        // the top border reliably while stuck.
                                        position: 'sticky',
                                        bottom: 0,
                                        zIndex: 10,
                                        boxShadow: 'inset 0 2px 0 var(--color-border)',
                                        color: 'var(--color-text)',
                                    };
                                    if (col.key === 'po') return <td key={col.key} style={base}>{fill(tp('orders.footerTotal'), { n: filteredPOs.length })}</td>;
                                    if (col.key === 'total') return <td key={col.key} style={base}>{formatCurrency(footerTotals.total)}</td>;
                                    if (col.key === 'balance') {
                                        return (
                                            <td key={col.key} style={{ ...base, color: footerTotals.balance > 0.005 ? '#ef4444' : '#10b981' }}>
                                                {formatCurrency(footerTotals.balance)}
                                            </td>
                                        );
                                    }
                                    return <td key={col.key} style={base} />;
                                })}
                                <td aria-hidden style={{ padding: 0, position: 'sticky', bottom: 0, zIndex: 10, background: 'var(--color-bg)', boxShadow: 'inset 0 2px 0 var(--color-border)' }} />
                            </tr>
                        </tfoot>
                    </table>
                    </div>
                    {/* Pagination */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 16px', borderTop: '1px solid var(--color-border)', flexWrap: 'wrap', gap: '10px' }}>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                            {fill(tp('orders.showing'), { from: sortedPOs.length === 0 ? 0 : (safePage - 1) * itemsPerPage + 1, to: Math.min(safePage * itemsPerPage, sortedPOs.length), total: sortedPOs.length })}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{tp('orders.show')}</span>
                                <select value={itemsPerPage} onChange={e => setItemsPerPage(Number(e.target.value))} style={{ padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--color-border)', fontSize: '12px', cursor: 'pointer', background: 'var(--color-surface)', color: 'var(--color-text)' }}>
                                    {[100, 200, 500].map(n => <option key={n} value={n}>{n}</option>)}
                                </select>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <button onClick={() => setCurrentPage(p => Math.max(1, p - 1))} disabled={safePage === 1} style={{ padding: '5px', opacity: safePage === 1 ? 0.4 : 1, border: '1px solid var(--color-border)', borderRadius: '8px', background: 'var(--color-surface)', cursor: safePage === 1 ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', color: 'var(--color-text)' }}>
                                    <ChevronLeft size={15} />
                                </button>
                                <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', margin: '0 8px' }}>
                                    {tp('orders.page')} <span style={{ fontWeight: 700, color: 'var(--color-text)' }}>{safePage}</span> {tp('orders.of')} {totalPages}
                                </span>
                                <button onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))} disabled={safePage === totalPages} style={{ padding: '5px', opacity: safePage === totalPages ? 0.4 : 1, border: '1px solid var(--color-border)', borderRadius: '8px', background: 'var(--color-surface)', cursor: safePage === totalPages ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', color: 'var(--color-text)' }}>
                                    <ChevronRight size={15} />
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* PO Form Modal */}
            {isModalOpen && (
                <div style={{
                    position: 'fixed', inset: 0, zIndex: 9999,
                    background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: isMobile ? '10px' : '24px'
                }}>
                    <div style={{
                        background: 'var(--color-surface)',
                        borderRadius: isMobile ? '16px' : '24px',
                        width: '100%',
                        maxWidth: '940px',
                        maxHeight: isMobile ? '96vh' : '92vh',
                        display: 'flex',
                        flexDirection: 'column',
                        boxShadow: '0 24px 48px rgba(0,0,0,0.2)',
                        overflow: 'hidden',
                        animation: 'slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1)'
                    }}>
                        {/* Modal Header */}
                        <div style={{ padding: '20px 28px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(99,102,241,0.04), rgba(139,92,246,0.04))' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                                <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                                    <FileText size={20} />
                                </div>
                                <div>
                                    <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>
                                        {editingPOId ? tp('orders.form.editTitle') : tp('orders.form.newTitle')}
                                    </h2>
                                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '2px 0 0 0' }}>{tp('orders.form.subtitle')}</p>
                                </div>
                            </div>
                            <button onClick={() => setIsModalOpen(false)} style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-muted)', width: '32px', height: '32px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.2s' }}>
                                <X size={18} />
                            </button>
                        </div>

                        {/* Modal Body */}
                        <div style={{ padding: isMobile ? '12px' : '24px 28px', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: isMobile ? '12px' : '24px' }}>
                            
                            {/* Section: Order Information */}
                            <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                <h4 style={{ fontSize: '13px', fontWeight: 700, marginBottom: '16px', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                    <ShoppingCart size={15} /> {tp('orders.form.orderInfo')}
                                </h4>
                                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: isMobile ? '10px' : '16px' }}>
                                    <div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                            <label style={{ fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.supplierReq')}</label>
                                            <button
                                                type="button"
                                                onClick={() => setIsAddSupplierOpen(true)}
                                                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', color: '#6366f1', fontSize: '12px', fontWeight: 600, cursor: 'pointer', padding: 0 }}
                                            >
                                                <Plus size={13} /> {tp('orders.supplier.title')}
                                            </button>
                                        </div>
                                        <select
                                            className="input-field"
                                            style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}
                                            value={supplierId}
                                            onChange={(e) => setSupplierId(e.target.value)}
                                        >
                                            <option value="">{tp('orders.form.selectSupplier')}</option>
                                            {activeSuppliers.map(s => (
                                                <option key={s.id} value={s.id}>{s.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('col.status')}</label>
                                        <select 
                                            className="input-field" 
                                            style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}
                                            value={status}
                                            onChange={(e) => setStatus(e.target.value as any)}
                                            disabled={linesLocked}
                                            title={linesLocked ? tp('orders.form.statusLocked') : undefined}
                                        >
                                            <option value="Draft">{poStatusLabel('Draft')}</option>
                                            <option value="Sent">{poStatusLabel('Sent')}</option>
                                            <option value="Received">{poStatusLabel('Received')}</option>
                                            <option value="Cancelled">{poStatusLabel('Cancelled')}</option>
                                        </select>
                                    </div>
                                </div>
                            </div>

                            {/* Section: Schedule & Dates */}
                            <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                <h4 style={{ fontSize: '13px', fontWeight: 700, marginBottom: '16px', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                    <Clock size={15} /> {tp('orders.form.schedule')}
                                </h4>
                                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr 1fr', gap: isMobile ? '10px' : '16px' }}>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.orderDateReq')}</label>
                                        <input type="date" className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }} value={orderDate} onChange={(e) => setOrderDate(e.target.value)} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.expectedDelivery')}</label>
                                        <input type="date" className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }} value={expectedDeliveryDate} onChange={(e) => setExpectedDeliveryDate(e.target.value)} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.paymentDueDate')}</label>
                                        <input type="date" className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }} value={paymentDueDate} onChange={(e) => setPaymentDueDate(e.target.value)} />
                                    </div>
                                </div>
                            </div>

                            {/* Section: Reference & Notes */}
                            <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                <h4 style={{ fontSize: '13px', fontWeight: 700, marginBottom: '16px', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                    <FileSignature size={15} /> {tp('orders.form.refNotes')}
                                </h4>
                                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: isMobile ? '10px' : '16px' }}>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.invoiceNumber')}</label>
                                        <input type="text" className="input-field" placeholder={tp('orders.form.invoicePlaceholder')} style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }} value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.notes')}</label>
                                        <input type="text" className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={tp('orders.form.notesPlaceholder')} />
                                    </div>
                                </div>
                            </div>

                            {/* Section: Line Items */}
                            <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                                    <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px', margin: 0 }}>
                                        <Package size={15} /> {tp('orders.form.lineItems')}
                                        <span style={{ background: 'var(--color-primary)', color: 'white', padding: '1px 8px', borderRadius: '12px', fontSize: '11px', fontWeight: 700, marginLeft: '4px' }}>{lines.length}</span>
                                    </h4>
                                    <button 
                                        className="primary-button" 
                                        onClick={addLine} 
                                        disabled={linesLocked}
                                        style={{ padding: '7px 14px', fontSize: '12px', borderRadius: '8px', display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 600 }}
                                    >
                                        <Plus size={14} /> {tp('orders.form.addLine')}
                                    </button>
                                </div>
                                {linesLocked && (
                                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '0 0 10px' }}>
                                        {tp('orders.form.linesLocked')}
                                    </p>
                                )}
                                {/* Mobile: fixed-width columns scroll sideways inside the card */}
                                <div style={{ borderRadius: '10px', overflow: 'hidden', overflowX: 'auto', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: isMobile ? '560px' : undefined }}>
                                        <thead>
                                            <tr style={{ background: 'rgba(0,0,0,0.025)' }}>
                                                <th style={{ padding: '10px 12px', textAlign: 'center', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px', width: '36px', borderBottom: '1px solid var(--color-border)' }}>#</th>
                                                <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px', borderBottom: '1px solid var(--color-border)' }}>{tp('col.product')}</th>
                                                <th style={{ padding: '10px 12px', textAlign: 'right', width: '80px', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px', borderBottom: '1px solid var(--color-border)' }}>{tp('col.qty')}</th>
                                                <th style={{ padding: '10px 12px', textAlign: 'right', width: '120px', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px', borderBottom: '1px solid var(--color-border)' }}>{tp('col.unitCost')}</th>
                                                <th style={{ padding: '10px 12px', textAlign: 'right', width: '120px', fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.5px', borderBottom: '1px solid var(--color-border)' }}>{tp('col.subtotal')}</th>
                                                <th style={{ padding: '10px 12px', width: '40px', borderBottom: '1px solid var(--color-border)' }}></th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {lines.map((line, index) => (
                                                <tr key={index} style={{ borderBottom: index < lines.length - 1 ? '1px solid var(--color-border)' : undefined, background: index % 2 === 1 ? 'rgba(0,0,0,0.01)' : undefined }}>
                                                    <td style={{ padding: '10px 12px', textAlign: 'center', fontSize: '12px', fontWeight: 600, color: 'var(--color-text-muted)' }}>{index + 1}</td>
                                                    <td style={{ padding: '10px 12px' }}>
                                                        <select
                                                            className="input-field"
                                                            style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', fontSize: '13px', border: '1px solid var(--color-border)' }}
                                                            value={line.product_id}
                                                            disabled={linesLocked}
                                                            onChange={(e) => {
                                                                if (e.target.value === '__new__') { setAddProductForLine(index); return; }
                                                                updateLine(index, 'product_id', e.target.value);
                                                            }}
                                                        >
                                                            <option value="">{tp('orders.form.selectProduct')}</option>
                                                            <option value="__new__">{tp('orders.form.createNewProduct')}</option>
                                                            {/* Inactive products are not offered, except the one this line already holds. */}
                                                            {products.filter(p => !p.inactive || p.id === line.product_id).map(p => (<option key={p.id} value={p.id}>{p.name}</option>))}
                                                        </select>
                                                    </td>
                                                    <td style={{ padding: '10px 12px' }}>
                                                        <input type="number" className="input-field" style={{ width: '100%', padding: '8px 10px', textAlign: 'right', borderRadius: '8px', fontSize: '13px', border: '1px solid var(--color-border)' }} value={line.quantity || ''} min="1" disabled={linesLocked} onChange={(e) => updateLine(index, 'quantity', parseInt(e.target.value) || 0)} />
                                                    </td>
                                                    <td style={{ padding: '10px 12px' }}>
                                                        <input type="number" className="input-field" style={{ width: '100%', padding: '8px 10px', textAlign: 'right', borderRadius: '8px', fontSize: '13px', border: '1px solid var(--color-border)' }} value={line.unit_price === 0 && line.product_id === '' ? '' : line.unit_price} min="0" step="0.01" onChange={(e) => updateLine(index, 'unit_price', parseFloat(e.target.value) || 0)} />
                                                    </td>
                                                    <td style={{ padding: '10px 12px', textAlign: 'right', fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                                                        {formatCurrency((line.quantity || 0) * (line.unit_price || 0))}
                                                    </td>
                                                    <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                                                        <button 
                                                            onClick={() => removeLine(index)} 
                                                            disabled={lines.length <= 1 || linesLocked} 
                                                            style={{ 
                                                                background: lines.length > 1 ? 'rgba(239,68,68,0.08)' : 'transparent', 
                                                                border: 'none', 
                                                                cursor: lines.length > 1 ? 'pointer' : 'not-allowed', 
                                                                color: lines.length > 1 ? '#ef4444' : 'var(--color-text-muted)', 
                                                                padding: '5px', borderRadius: '6px', transition: 'all 0.2s',
                                                            }}
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>

                        {/* Modal Footer */}
                        <div style={{ padding: isMobile ? '12px 14px' : '18px 28px', borderTop: '2px solid var(--color-border)', background: 'linear-gradient(135deg, rgba(99,102,241,0.03), rgba(139,92,246,0.03))', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: isMobile ? '8px' : '12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                <span style={{ fontSize: '13px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>{tp('col.total')}</span>
                                <span style={{ fontSize: isMobile ? '20px' : '24px', fontWeight: 800, color: 'var(--color-primary)', letterSpacing: '-0.5px' }}>{formatCurrency(totalAmount)}</span>
                                <span style={{ fontSize: '12px', color: 'var(--color-text-muted)', background: 'var(--color-bg)', padding: '3px 10px', borderRadius: '12px', fontWeight: 600 }}>{fill(tp(lines.length !== 1 ? 'orders.form.itemsN' : 'orders.form.items1'), { n: lines.length })}</span>
                            </div>
                            <div style={{ display: 'flex', gap: '10px', flex: isMobile ? '1 1 100%' : 'none' }}>
                                <button className="secondary-button" onClick={() => setIsModalOpen(false)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600, fontSize: '14px', flex: isMobile ? '0 0 auto' : undefined }}>{t('common.cancel')}</button>
                                <button className="primary-button" onClick={handleSave} disabled={!isFormValid || isSavingPO} style={{ padding: '10px 24px', borderRadius: '10px', fontWeight: 600, fontSize: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flex: isMobile ? 1 : undefined }}>
                                    <CheckCircle2 size={16} /> {isSavingPO ? tp('common.saving') : editingPOId ? tp('orders.form.update') : tp('orders.form.create')}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            
            {/* View Details Modal */}
            {viewPO && (() => {
                const statusCfg = getStatusConfig(viewPO.status);
                const payCfg = getPaymentConfig(viewPO.payment_status || 'Unpaid');
                const paid = Number(viewPO.amount_paid) || 0;
                const balance = poOutstanding(viewPO);
                const isOverdue = isPOOverdue(viewPO);
                return (
                    <div
                        onClick={() => setViewPO(null)}
                        style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}
                    >
                        <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--color-surface)', borderRadius: '24px', width: '100%', maxWidth: '760px', maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 24px 48px rgba(0,0,0,0.2)', overflow: 'hidden', animation: 'slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1)' }}>
                            {/* Header */}
                            <div style={{ padding: '20px 28px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(99,102,241,0.04), rgba(139,92,246,0.04))' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                                    <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                                        <FileText size={20} />
                                    </div>
                                    <div>
                                        <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>PO-{viewPO.id.substring(0, 8).toUpperCase()}</h2>
                                        <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '2px 0 0 0' }}>{viewPO.supplier?.name || tp('common.unknownSupplier')}</p>
                                    </div>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ padding: '3px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', backgroundColor: statusCfg.bg, color: statusCfg.color }}>{poStatusLabel(viewPO.status)}</span>
                                    <span style={{ padding: '3px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', backgroundColor: payCfg.bg, color: payCfg.color }}>{payStatusLabel(viewPO.payment_status || 'Unpaid')}</span>
                                    <button onClick={() => setViewPO(null)} style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-muted)', width: '32px', height: '32px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                        <X size={18} />
                                    </button>
                                </div>
                            </div>

                            {/* Body */}
                            <div style={{ padding: '24px 28px', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '20px' }}>
                                {/* Info grid */}
                                <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '14px' }}>
                                    <DetailItem label={tp('orders.orderDate')} value={viewPO.order_date ? new Date(viewPO.order_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'} />
                                    <DetailItem label={tp('orders.form.expectedDelivery')} value={viewPO.expected_delivery_date ? new Date(viewPO.expected_delivery_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'} />
                                    <DetailItem label={tp('orders.view.paymentDue')} value={viewPO.payment_due_date ? new Date(viewPO.payment_due_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'} valueColor={isOverdue ? '#ef4444' : undefined} />
                                    <DetailItem label={tp('orders.view.invoiceNo')} value={viewPO.invoice_number || '—'} />
                                    {viewPO.notes && <DetailItem label={tp('orders.form.notes')} value={viewPO.notes} span />}
                                </div>

                                {/* Line items */}
                                <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                    <h4 style={{ fontSize: '13px', fontWeight: 700, marginBottom: '14px', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                        <Package size={15} /> {tp('orders.form.lineItems')}
                                        <span style={{ background: 'var(--color-primary)', color: 'white', padding: '1px 8px', borderRadius: '12px', fontSize: '11px', fontWeight: 700, marginLeft: '4px' }}>{viewPO.items?.length || 0}</span>
                                    </h4>
                                    <div style={{ borderRadius: '10px', overflow: 'hidden', border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}>
                                        {/* Scrolls sideways once a column is dragged wider (the card clips overflow). */}
                                        <div style={{ overflowX: 'auto' }}>
                                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                            <thead>
                                                <tr style={{ background: 'rgba(0,0,0,0.025)' }}>
                                                    <th style={viewTh('36px', 'center')}>#</th>
                                                    <th style={viewTh(undefined, 'left')}>{tp('col.product')}</th>
                                                    <th style={viewTh('80px', 'right')}>{tp('col.qty')}</th>
                                                    <th style={viewTh('110px', 'right')}>{tp('col.unitCost')}</th>
                                                    <th style={viewTh('110px', 'right')}>{tp('col.subtotal')}</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {(viewPO.items || []).map((item: any, idx: number) => (
                                                    <tr key={item.id || idx} style={{ borderTop: idx > 0 ? '1px solid var(--color-border)' : undefined, background: idx % 2 === 1 ? 'rgba(0,0,0,0.01)' : undefined }}>
                                                        <td style={{ padding: '10px 12px', textAlign: 'center', fontSize: '12px', fontWeight: 600, color: 'var(--color-text-muted)' }}>{idx + 1}</td>
                                                        <td style={{ padding: '10px 12px', fontSize: '13px', fontWeight: 500 }}>{item.product?.name || '—'}</td>
                                                        <td style={{ padding: '10px 12px', textAlign: 'right', fontSize: '13px', fontWeight: 600 }}>{item.quantity}</td>
                                                        <td style={{ padding: '10px 12px', textAlign: 'right', fontSize: '13px' }}>{formatCurrency(item.unit_price || 0)}</td>
                                                        <td style={{ padding: '10px 12px', textAlign: 'right', fontSize: '13px', fontWeight: 600 }}>{formatCurrency((item.quantity || 0) * (item.unit_price || 0))}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                        </div>
                                    </div>
                                </div>

                                {/* Payments */}
                                <div style={{ background: 'var(--color-bg)', padding: isMobile ? '12px' : '20px', borderRadius: '14px', border: '1px solid var(--color-border)' }}>
                                    <h4 style={{ fontSize: '13px', fontWeight: 700, marginBottom: '14px', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', gap: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                        <DollarSign size={15} /> {tp('orders.view.paymentHistory')}
                                        <span style={{ background: '#10b981', color: 'white', padding: '1px 8px', borderRadius: '12px', fontSize: '11px', fontWeight: 700, marginLeft: '4px' }}>{viewPayments.length}</span>
                                    </h4>
                                    {viewPaymentsLoading ? (
                                        <div style={{ padding: '16px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.view.loadingPayments')}</div>
                                    ) : viewPayments.length === 0 ? (
                                        <div style={{ padding: '16px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-muted)', fontStyle: 'italic' }}>{tp('orders.view.noPayments')}</div>
                                    ) : (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                            {viewPayments.map((p: any) => (
                                                <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '10px 14px' }}>
                                                    <div>
                                                        <div style={{ fontSize: '13px', fontWeight: 600 }}>{p.payment_date ? new Date(p.payment_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '—'}</div>
                                                        <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>{[p.payment_method && methodLabel(p.payment_method), p.notes].filter(Boolean).join(' · ') || '—'}</div>
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                                        <div style={{ fontSize: '14px', fontWeight: 700, color: '#10b981' }}>{formatCurrency(Number(p.amount) || 0)}</div>
                                                        <button onClick={() => handleDeleteViewPayment(p)} title={tp('orders.view.deletePayment')} style={{ background: 'rgba(239,68,68,0.08)', border: 'none', cursor: 'pointer', color: '#ef4444', padding: '6px', borderRadius: '6px' }}>
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Footer */}
                            <div style={{ padding: '18px 28px', borderTop: '2px solid var(--color-border)', background: 'linear-gradient(135deg, rgba(99,102,241,0.03), rgba(139,92,246,0.03))', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '20px' }}>
                                    <div><span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{tp('col.total')} </span><span style={{ fontSize: '18px', fontWeight: 800 }}>{formatCurrency(viewPO.total_amount || 0)}</span></div>
                                    <div><span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{tp('orders.view.paid')} </span><span style={{ fontSize: '18px', fontWeight: 800, color: '#10b981' }}>{formatCurrency(paid)}</span></div>
                                    <div><span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{tp('orders.col.balance')} </span><span style={{ fontSize: '18px', fontWeight: 800, color: balance > 0.005 ? '#ef4444' : '#10b981' }}>{formatCurrency(balance)}</span></div>
                                </div>
                                <div style={{ display: 'flex', gap: '10px' }}>
                                    <button className="secondary-button" onClick={() => handleCopyPO(viewPO)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                        <Copy size={15} /> {tp('orders.copyDetails')}
                                    </button>
                                    <button className="secondary-button" onClick={() => setViewPO(null)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600 }}>{t('common.close')}</button>
                                </div>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* Create Product sub-modal (opened from a line item's dropdown) */}
            {addProductForLine !== null && (
                <div
                    style={{
                        position: 'fixed', inset: 0, zIndex: 10000,
                        background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: isMobile ? '10px' : '24px'
                    }}
                    onClick={() => { if (!isSavingProduct) setAddProductForLine(null); }}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            background: 'var(--color-surface)', borderRadius: isMobile ? '16px' : '24px', width: '100%', maxWidth: '520px',
                            maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden',
                            boxShadow: '0 24px 48px rgba(0,0,0,0.2)', animation: 'slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1)'
                        }}
                    >
                        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(99,102,241,0.04), rgba(139,92,246,0.04))' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                                    <Package size={18} />
                                </div>
                                <div>
                                    <h2 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>{tp('orders.product.title')}</h2>
                                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '2px 0 0 0' }}>{tp('orders.product.subtitle')}</p>
                                </div>
                            </div>
                            <button onClick={() => setAddProductForLine(null)} style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-muted)', width: '32px', height: '32px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                <X size={18} />
                            </button>
                        </div>
                        <div style={{ padding: isMobile ? '14px' : '20px 24px', overflowY: 'auto', display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: '12px 16px' }}>
                            {([
                                { key: 'name', label: tp('orders.product.name'), placeholder: tp('orders.product.namePlaceholder'), type: 'text', autoFocus: true },
                                { key: 'model', label: tp('orders.product.model'), placeholder: tp('common.optional'), type: 'text' },
                                { key: 'category', label: tp('orders.product.category'), placeholder: tp('common.optional'), type: 'text' },
                                { key: 'purchase_cost', label: tp('orders.product.purchaseCost'), placeholder: '0.00', type: 'number' },
                                { key: 'price', label: tp('orders.product.salePrice'), placeholder: '0.00', type: 'number' },
                            ] as const).map(f => (
                                <div key={f.key}>
                                    <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{f.label}</label>
                                    <input
                                        type={f.type}
                                        min={f.type === 'number' ? 0 : undefined}
                                        step={f.type === 'number' ? 0.01 : undefined}
                                        className="input-field"
                                        autoFocus={'autoFocus' in f && f.autoFocus}
                                        placeholder={f.placeholder}
                                        style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', boxSizing: 'border-box' }}
                                        value={newProduct[f.key]}
                                        onChange={(e) => setNewProduct(prev => ({ ...prev, [f.key]: e.target.value }))}
                                        onKeyDown={(e) => { if (e.key === 'Enter') handleCreateProduct(); }}
                                    />
                                </div>
                            ))}
                        </div>
                        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                            <button className="secondary-button" disabled={isSavingProduct} onClick={() => setAddProductForLine(null)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600 }}>{t('common.cancel')}</button>
                            <button className="primary-button" disabled={isSavingProduct || !newProduct.name.trim()} onClick={handleCreateProduct} style={{ padding: '10px 24px', borderRadius: '10px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <CheckCircle2 size={16} /> {isSavingProduct ? tp('common.saving') : tp('orders.product.title')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Add Supplier sub-modal (opened from inside the PO form) */}
            {isAddSupplierOpen && (
                <div
                    style={{
                        position: 'fixed', inset: 0, zIndex: 10000,
                        background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: isMobile ? '10px' : '24px'
                    }}
                    onClick={() => { if (!isSavingSupplier) setIsAddSupplierOpen(false); }}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            background: 'var(--color-surface)', borderRadius: isMobile ? '16px' : '24px', width: '100%', maxWidth: '520px',
                            maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden',
                            boxShadow: '0 24px 48px rgba(0,0,0,0.2)', animation: 'slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1)'
                        }}
                    >
                        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(99,102,241,0.04), rgba(139,92,246,0.04))' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                                    <Plus size={18} />
                                </div>
                                <div>
                                    <h2 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>{tp('orders.supplier.title')}</h2>
                                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '2px 0 0 0' }}>{tp('orders.supplier.subtitle')}</p>
                                </div>
                            </div>
                            <button onClick={() => setIsAddSupplierOpen(false)} style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-muted)', width: '32px', height: '32px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                <X size={18} />
                            </button>
                        </div>
                        <div style={{ padding: isMobile ? '14px' : '20px 24px', overflowY: 'auto', display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: '12px 16px' }}>
                            {([
                                { key: 'name', label: tp('orders.supplier.name'), placeholder: tp('orders.supplier.namePlaceholder'), autoFocus: true },
                                { key: 'contact_name', label: tp('orders.supplier.contact'), placeholder: tp('common.optional') },
                                { key: 'phone', label: tp('orders.supplier.phone'), placeholder: tp('common.optional') },
                                { key: 'tax_id', label: tp('orders.supplier.taxId'), placeholder: tp('common.optional') },
                                { key: 'email', label: tp('orders.supplier.email'), placeholder: tp('common.optional') },
                                { key: 'address', label: tp('orders.supplier.address'), placeholder: tp('common.optional') },
                            ] as const).map(f => (
                                <div key={f.key}>
                                    <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{f.label}</label>
                                    <input
                                        type="text"
                                        className="input-field"
                                        autoFocus={'autoFocus' in f && f.autoFocus}
                                        placeholder={f.placeholder}
                                        style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', boxSizing: 'border-box' }}
                                        value={newSupplier[f.key]}
                                        onChange={(e) => setNewSupplier(prev => ({ ...prev, [f.key]: e.target.value }))}
                                        onKeyDown={(e) => { if (e.key === 'Enter') handleCreateSupplier(); }}
                                    />
                                </div>
                            ))}
                        </div>
                        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                            <button className="secondary-button" disabled={isSavingSupplier} onClick={() => setIsAddSupplierOpen(false)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600 }}>{t('common.cancel')}</button>
                            <button className="primary-button" disabled={isSavingSupplier || !newSupplier.name.trim()} onClick={handleCreateSupplier} style={{ padding: '10px 24px', borderRadius: '10px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <CheckCircle2 size={16} /> {isSavingSupplier ? tp('common.saving') : tp('orders.supplier.create')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Payment Modal */}
            {isPaymentModalOpen && (
                <div style={{
                    position: 'fixed', inset: 0, zIndex: 10000,
                    background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(8px)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
                }}>
                    <div style={{
                        background: 'var(--color-surface)',
                        borderRadius: '24px',
                        width: '100%',
                        maxWidth: '520px',
                        display: 'flex',
                        flexDirection: 'column',
                        boxShadow: '0 24px 48px rgba(0,0,0,0.2)',
                        overflow: 'hidden',
                        animation: 'slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1)'
                    }}>
                        {/* Payment Header */}
                        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(16,185,129,0.04), rgba(52,211,153,0.04))' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'linear-gradient(135deg, #10b981, #34d399)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
                                    <DollarSign size={18} />
                                </div>
                                <div>
                                    <h2 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>{tp('orders.recordPayment')}</h2>
                                    <p style={{ fontSize: '11px', color: 'var(--color-text-secondary)', margin: '1px 0 0 0' }}>{tp('orders.payment.subtitle')}</p>
                                </div>
                            </div>
                            <button onClick={() => setIsPaymentModalOpen(false)} style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-muted)', width: '32px', height: '32px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                <X size={18} />
                            </button>
                        </div>

                        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                            {/* Remaining Balance Display */}
                            {payingPORemaining > 0 && (
                                <div style={{ background: 'rgba(239,68,68,0.04)', border: '1px solid rgba(239,68,68,0.12)', borderRadius: '12px', padding: '14px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>{tp('orders.payment.remaining')}</span>
                                    <span style={{ fontSize: '20px', fontWeight: 700, color: '#ef4444' }}>{formatCurrency(payingPORemaining)}</span>
                                </div>
                            )}

                            {/* Amount Input */}
                            <div>
                                <MoneyInput
                                    field={payField}
                                    label={tp('orders.payment.amountToPay')}
                                    required
                                    allowKhr
                                    onToggleCurrency={payCoupling.onToggleCurrency}
                                    khrUnavailableReason={payCoupling.khrUnavailableReason}
                                    inputStyle={{ padding: '12px 14px', borderRadius: '10px', fontSize: '16px', fontWeight: 600 }}
                                />
                                {payingPORemaining > 0 && (
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px', marginTop: '10px' }}>
                                        {[
                                            { label: tp('orders.payment.full'), pct: 1, color: '#10b981' },
                                            { label: '75%', pct: 0.75, color: '#3b82f6' },
                                            { label: '50%', pct: 0.5, color: '#f59e0b' },
                                            { label: '25%', pct: 0.25, color: '#8b5cf6' },
                                        ].map(btn => (
                                            <button 
                                                key={btn.pct}
                                                onClick={() => setPaymentAmount(Math.round(payingPORemaining * btn.pct * 100) / 100)} 
                                                style={{ 
                                                    padding: '8px 6px', fontSize: '12px', fontWeight: 700, border: '1px solid var(--color-border)', borderRadius: '8px',
                                                    background: Math.abs(Number(paymentAmount) - Math.round(payingPORemaining * btn.pct * 100) / 100) < 0.005 ? btn.color : 'var(--color-bg)',
                                                    color: Math.abs(Number(paymentAmount) - Math.round(payingPORemaining * btn.pct * 100) / 100) < 0.005 ? 'white' : btn.color,
                                                    cursor: 'pointer', transition: 'all 0.2s',
                                                    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px',
                                                }}
                                            >
                                                <span>{btn.label}</span>
                                                <span style={{ fontSize: '10px', opacity: 0.8 }}>{formatCurrency(Math.round(payingPORemaining * btn.pct * 100) / 100)}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Date & Method */}
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.payment.dateReq')}</label>
                                    <input type="date" className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)' }} value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
                                </div>
                                <div>
                                    <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.payment.method')}</label>
                                    <select className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)' }} value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
                                        <option value="Cash">{methodLabel('Cash')}</option>
                                        <option value="Bank Transfer">{methodLabel('Bank Transfer')}</option>
                                        <option value="On Credit">{methodLabel('On Credit')}</option>
                                    </select>
                                </div>
                            </div>

                            {/* Paid from (ledger account) */}
                            <div>
                                <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.payment.paidFromReq')}</label>
                                <select
                                    className="input-field d2-khmer"
                                    style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '14px', border: '1px solid var(--color-border)' }}
                                    value={payingAccountId}
                                    onChange={(e) => payCoupling.onAccountChange(e.target.value)}
                                >
                                    <option value="">{tp('common.bankOrCash')}</option>
                                    <CashBankOptions accounts={paymentAccounts} />
                                </select>
                                {paymentAccounts.length === 0 && (
                                    <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--color-text-muted)' }}>
                                        {tp('orders.payment.noAccounts')}
                                    </div>
                                )}
                            </div>

                            {/* Notes */}
                            <div>
                                <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500, fontSize: '13px', color: 'var(--color-text-secondary)' }}>{tp('orders.form.notes')}</label>
                                <textarea className="input-field" style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', minHeight: '60px', fontSize: '14px', border: '1px solid var(--color-border)', resize: 'vertical' }} value={paymentNotes} onChange={(e) => setPaymentNotes(e.target.value)} placeholder={tp('orders.payment.notesPlaceholder')} />
                            </div>
                        </div>

                        {/* Payment Footer */}
                        <div style={{ padding: '18px 24px', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'flex-end', gap: '10px', background: 'rgba(0,0,0,0.01)' }}>
                            <button className="secondary-button" onClick={() => setIsPaymentModalOpen(false)} style={{ padding: '10px 20px', borderRadius: '10px', fontWeight: 600 }}>{t('common.cancel')}</button>
                            <button className="primary-button" onClick={handleSavePayment} disabled={!paymentAmount || paymentAmount <= 0 || payField.rateInvalid} style={{ padding: '10px 24px', borderRadius: '10px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <CheckCircle2 size={16} /> {tp('orders.recordPayment')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            
            <style>
                {`
                @keyframes slideUp {
                    from { opacity: 0; transform: translateY(20px) scale(0.98); }
                    to { opacity: 1; transform: translateY(0) scale(1); }
                }
                `}
            </style>

            {/* Receive into stock: the same dialog Goods Receipts' New Receipt
                shows — confirm the order and pick the warehouse. */}
            {receivePO && (
                <div onClick={() => setReceivePO(null)} style={{ position: 'fixed', inset: 0, zIndex: 1500, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
                    <div onClick={e => e.stopPropagation()} className="glass-panel" style={{ background: 'var(--color-surface)', borderRadius: '16px', width: '100%', maxWidth: '420px', padding: '24px' }}>
                        <h3 style={{ fontSize: '16px', fontWeight: 700, margin: '0 0 14px', color: 'var(--color-text-main)' }}>{tp('orders.receiveIntoStock')}</h3>
                        <div className="d2-khmer" style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
                            PO-{receivePO.id.substring(0, 8).toUpperCase()} · {receivePO.supplier?.name || '—'} · {formatCurrency(receivePO.total_amount || 0)}
                        </div>
                        {warehouses.length > 0 && (
                            <div>
                                <label style={{ display: 'block', fontSize: '13px', fontWeight: 500, marginBottom: '6px', color: 'var(--color-text-main)' }}>{t('ui.purchase.receiving.intoWarehouse')}</label>
                                <select className="d2-khmer" value={receiveIntoId} onChange={e => setReceiveIntoId(e.target.value)}
                                    style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-text-main)', fontSize: '14px', outline: 'none', boxSizing: 'border-box', cursor: 'pointer' }}>
                                    {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                                </select>
                            </div>
                        )}
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '20px' }}>
                            <button onClick={() => setReceivePO(null)} style={{ padding: '9px 16px', borderRadius: '8px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-text-main)', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}>
                                {t('common.cancel')}
                            </button>
                            <button
                                onClick={confirmReceivePO}
                                disabled={receivingId === receivePO.id}
                                style={{ padding: '9px 16px', borderRadius: '8px', border: 'none', background: '#4c5fd0', color: 'white', fontSize: '13px', fontWeight: 600, cursor: receivingId === receivePO.id ? 'not-allowed' : 'pointer', opacity: receivingId === receivePO.id ? 0.6 : 1 }}
                            >
                                {receivingId === receivePO.id ? t('ui.purchase.common.receiving') : t('ui.purchase.receiving.receive')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            <PurchaseReturnModal po={returnPO} onClose={() => setReturnPO(null)}
                supplierName={returnPO?.supplier?.name}
                returnToSupplier={returnToSupplier} />
        </div>
    );
};

// Helpers for the View Details modal
const DetailItem: React.FC<{ label: string; value: React.ReactNode; valueColor?: string; span?: boolean }> = ({ label, value, valueColor, span }) => (
    <div style={span ? { gridColumn: '1 / -1' } : undefined}>
        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.4px', marginBottom: '4px' }}>{label}</div>
        <div style={{ fontSize: '13px', fontWeight: 500, color: valueColor || 'var(--color-text)' }}>{value}</div>
    </div>
);

const viewTh = (width?: string, align: 'left' | 'right' | 'center' = 'left'): React.CSSProperties => ({
    padding: '10px 12px', textAlign: align, fontSize: '11px', fontWeight: 700, color: 'var(--color-text-muted)',
    textTransform: 'uppercase', letterSpacing: '0.5px', width, borderBottom: '1px solid var(--color-border)'
});

export default PurchaseOrdersPage;
