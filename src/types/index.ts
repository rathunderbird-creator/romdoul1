import type { DiscountPreset } from '../utils/discountPresets';
export type { DiscountPreset };
export interface Product {
    id: string;
    name: string;
    model: string;
    sku?: string;
    price: number;
    purchaseCost?: number;
    stock: number;
    lowStockThreshold?: number;
    unitOfMeasure?: string;
    lowStockAlert?: boolean;
    reorderLevel?: number;
    image: string;
    category: string;
    invoiceNumber?: string;
    supplier?: string;
    // false = soft-deleted (deleteProduct); such rows never reach the store.
    isActive?: boolean;
    // true = no longer sold: kept in Inventory and reports, hidden from the
    // pickers that start a new sale (products.inactive, add_product_inactive.sql).
    inactive?: boolean;
    createdAt?: string;
}

export interface InventoryItem {
    id: string;
    productId: string;
    costOfPurchase: number;
    status: 'in_stock' | 'sold' | 'returned';
    saleId?: string;
    createdAt?: string;
}


export interface CartItem extends Product {
    quantity: number;
}

export interface Customer {
    id: string;
    name: string;
    phone: string;
    email?: string;
    address?: string; // keeping it simple for now
    city?: string;
    platform?: 'Facebook' | 'TikTok' | 'Telegram' | 'Walk-in';
    page?: string;
}

// A deposit or payment a Salesman entered, not yet confirmed as received
// (persisted: sales.payment_claim, migrations/add_payment_claim.sql). The
// order stays Unpaid with nothing booked until Admin, Customer Care or an
// Accountant confirms it on the Orders page.
export interface PaymentClaim {
    status: 'Deposit' | 'Paid' | 'PdFee';
    amount: number;          // USD
    method?: string;
    date?: string;           // YYYY-MM-DD
    by?: string;
    at: string;              // ISO time
    currency?: 'USD' | 'KHR';
    original_amount?: number;
    exchange_rate?: number;
}

export interface Sale {
    id: string;
    items: CartItem[];
    total: number;
    date: string; // ISO string
    discount?: number;
    paymentMethod: 'Cash' | 'Card' | 'QR' | 'Bank Transfer' | 'COD';
    type: 'POS' | 'Online';
    salesman?: string;
    customerCare?: string;
    remark?: string;
    // Why it ended Returned/Cancelled/ReStock (Sales Setup › Rejection
    // Reasons); null clears it. Needs migrations/add_sales_return_reason.sql.
    returnReason?: string | null;
    amountReceived?: number;
    settleDate?: string;
    // Upfront deposit (always kept, even if the order is later cancelled/returned).
    depositAmount?: number;
    depositDate?: string;
    depositMethod?: string;
    depositAccountId?: string; // chart-of-accounts cash/bank account the settlement is deposited into (persisted: sales.deposit_account_id)
    codCollected?: boolean; // the courier collected this order's money: its receipt debits 1210 COD receivable, not cash/bank (persisted: sales.cod_collected, migrations/add_cod_receivable.sql; set true by set_order_payment when Get File books the receipt for a courier ticked in Sales Setup; the mapper reads every row as true/false, and a false is only a decision on a settled order — utils/cashBankAccounts defaultCodCollected)
    getFileBooked?: boolean; // a Get File whose receipt was booked as COD at Get File (a courier ticked in Sales Setup): treated as paid (persisted: sales.get_file_booked, add_order_payment_functions.sql)
    codHolder?: string; // who holds a COD order's money: 'courier' (receivable 1210, the default) or 'deliveryman' (1220) — the Collected popup's "Money held by" (persisted: sales.cod_holder, add_order_payment_functions.sql)
    paymentClaim?: PaymentClaim | null;
    customKhrAmount?: number; // manual override for the receipt's TOTAL/REMAINING KH(៛); undefined = computed live from the exchange rate (persisted: sales.custom_khr_amount)
    depositAccountName?: string; // transient, UI-only: resolved account name passed through updateOrder() for the income transaction's "Pay by" — never persisted to the sales table itself
    receiptReference?: string; // transient, UI-only: cheque/transfer reference passed through updateOrder() for the income transaction — never persisted to the sales table
    receiptNotes?: string; // transient, UI-only: note passed through updateOrder() for the income transaction — never persisted to the sales table
    expectedShippingStatus?: string; // transient, UI-only: the shipping status an edit form showed, so updateOrder() can tell a status left alone from a requested change — never persisted
    expectedPaymentStatus?: string; // transient, UI-only: the status an edit form loaded with, so updateOrder() can tell a field left alone from a requested change — never persisted
    postToLedger?: boolean; // transient, UI-only: when true, updateOrder() also posts a Draft journal entry for this payment — never persisted to the sales table
    lastEditedAt?: string; // ISO string
    lastEditedBy?: string;
    paymentStatus?: 'Unpaid' | 'Deposit' | 'Paid' | 'PdFee' | 'Get File' | 'Collected' | 'Cancel';
    orderStatus?: 'Open' | 'Closed';
    orderIndex?: number;
    pageSource?: string;
    isPrinted?: boolean;
    customer?: {
        id?: string; // Added optional ID to link to Customer entity
        name: string;
        phone: string;
        city?: string; // Added city
        district?: string;
        commune?: string;
        village?: string;
        address?: string;
        platform?: 'Facebook' | 'TikTok' | 'Telegram' | 'Walk-in';
        page?: string;
    };
    shipping?: {
        company: string;
        trackingNumber: string;
        status: 'Pending' | 'Shipped' | 'Delivered' | 'Cancelled' | 'Returned' | 'ReStock' | 'Drafted' | 'Confirmed';
        cost: number;
        staffName?: string;
    };
}

export interface Restock {
    id: string;
    productId: string;
    quantity: number;
    cost: number;
    date: string;
    addedBy?: string;
    note?: string;
}

export type MoneyCurrency = 'USD' | 'KHR';
// A payment's riel details (src/utils/currency.ts MoneyMeta).
export type MoneyRecord = { currency: MoneyCurrency; original_amount: number; exchange_rate: number };
// How an order's payment already booked was received, read from its income
// row: dollars, or riel with the riel amount and the rate it was taken at.
// Re-opening that payment's form starts in the same currency.
export type PaidMoney = { currency: 'USD' } | { currency: 'KHR'; original_amount: number; exchange_rate: number };

export interface Transaction {
    id: string;
    type: 'Income' | 'Expense';
    amount: number;
    category?: string;
    description?: string;
    date: string;
    added_by?: string;
    created_at?: string;
    shipping_co?: string | null;
    pay_by?: string | null;
    // Riel (KHR) payment: the riel amount entered and the rate used
    // (migrations/add_khr_currency.sql). NULL/absent = USD.
    currency?: MoneyCurrency | null;
    original_amount?: number | null;
    exchange_rate?: number | null;
}

export interface StaffAttendance {
    id: string;
    userId: string;
    date: string;
    status: 'Present' | 'Absent' | 'Late' | 'Half Day' | 'Leave';
    clockIn?: string;
    clockOut?: string;
    notes?: string;
}

export interface TelegramConfig {
    id: string;
    name: string;
    botToken: string;
    chatId: string;
    triggerStatuses: string[];
    messageTemplate?: string;
    note?: string;
}

export interface BlockedCustomer {
    phone: string;
    name: string;
    reason?: string;
    blockedAt: string;
    blockedBy?: string;
}

export interface CustomDistrict {
    code: string;
    provinceCode: string;
    khmer: string;
    latin: string;
}

export interface CustomCommune {
    code: string;
    districtCode: string;
    khmer: string;
    latin: string;
}

export interface StoreContextType {
    products: Product[];
    cart: CartItem[];
    sales: Sale[];
    restocks: Restock[]; // Added restocks
    transactions: Transaction[]; // Added transactions
    customers: Customer[]; // Added customers
    productsUpdatedAt: number; // Added to trigger re-fetches
    salesUpdatedAt: number;
    addToCart: (product: Product) => void;
    removeFromCart: (productId: string) => void;
    updateCartQuantity: (productId: string, quantity: number) => void;
    updateCart: (items: CartItem[]) => void;
    clearCart: () => void;
    processSale: (paymentMethod: Sale['paymentMethod'], discount?: number, customer?: Sale['customer']) => Promise<Sale | undefined>;
    addOnlineOrder: (order: Omit<Sale, 'id'>, opts?: { money?: MoneyRecord }) => Promise<Sale>;
    // Whether this store can hold a Salesman's unconfirmed payment
    // (migrations/add_payment_claim.sql has been run).
    paymentClaimsReady: () => Promise<boolean>;
    // Resolves false when the change was refused or failed (the user has been told; nothing of it was written).
    updateOrderStatus: (id: string, status: NonNullable<Sale['shipping']>['status'], trackingNumber?: string, shippingCompany?: string, opts?: { skipDispatchGuard?: boolean; shownStatus?: string; expectedStatus?: string; onRefused?: (message: string) => void; customer?: { name?: string; phone?: string } }) => Promise<boolean>;
    // Returns the created product (null on failure) so callers can select it.
    addProduct: (product: Omit<Product, 'id'>) => Promise<Product | null>;
    updateProduct: (id: string, product: Partial<Product>) => Promise<void>;
    deleteProduct: (id: string) => Promise<void>;
    deleteProducts: (ids: string[]) => Promise<void>;
    // Mark products inactive (true) or active again (false). Throws on failure.
    setProductsInactive: (ids: string[], inactive: boolean) => Promise<void>;
    // opts.money: the riel details of the money this save books (the
    // income row and its journal entry are tagged after the save).
    updateOrder: (id: string, updates: Partial<Sale>, opts?: { money?: MoneyRecord & { category?: string }; expectMoney?: { deposit: number; total: number }; noticeSink?: string[] }) => Promise<boolean>; // false: not everything was saved (the user has been told why); noticeSink collects notices/refusals instead of alert() per save (bulk edits show one combined dialog)
    updateOrders: (ids: string[], updates: Partial<Sale>) => Promise<void>;
    deleteOrders: (ids: string[]) => Promise<void>;
    restoreOrders: (ids: string[]) => Promise<void>;
    reorderRows: (activeIds: string[], overId: string, leadId: string) => void;

    // Product Ordering
    productOrder: string[];
    updateProductOrder: (order: string[]) => void;

    // Restock Management
    addStock: (productId: string, quantity: number, cost?: number, note?: string, supplier?: string) => Promise<void>;
    // Receives a purchase order (stock, Received status and its purchase
    // entry, in one transaction); resolves to notices worth showing.
    receivePurchaseOrder: (poId: string, opts?: { reopenCancelled?: boolean; warehouseId?: string }) => Promise<string[]>;
    // Sets stock to a counted figure through set_product_stock (a posted
    // stock adjustment: layers, movement and ADJ entry). Throws on failure.
    adjustStock: (productId: string, newStock: number, note: string, reason?: StockCountReason) => Promise<void>;

    // Customer Management
    addCustomer: (customer: Omit<Customer, 'id'>) => void;
    updateCustomer: (id: string, customer: Partial<Customer>) => void;
    deleteCustomer: (id: string) => void;

    // Transaction Management
    addTransaction: (transaction: Omit<Transaction, 'id' | 'created_at'>) => Promise<void>;
    updateTransaction: (id: string, transaction: Partial<Transaction>) => Promise<void>;
    deleteTransaction: (id: string) => Promise<void>;
    deleteTransactions: (ids: string[]) => Promise<void>;

    refreshData: (silent?: boolean) => Promise<void>;
    loadMoreOrders: () => Promise<void>;
    hasMoreOrders: boolean;
    isLoadingMore: boolean;

    shippingCompanies: string[];
    shippingRates: Record<string, number>;
    updateShippingRate: (company: string, rate: number) => Promise<void>;
    /** Saves several companies' rates in one config write (scoped to shippingRates). */
    updateShippingRates: (rates: Record<string, number>) => Promise<void>;
    // Per-company tracking page URL templates ({tracking} = waybill number).
    trackingUrlTemplates: Record<string, string>;
    updateTrackingUrlTemplate: (company: string, template: string) => Promise<void>;
    // Couriers whose Get File books the order's receipt at once to 1210 COD
    // receivable (Sales Setup › Shipping Company; app_config
    // codGetFileCompanies, read by set_order_payment).
    codGetFileCompanies: string[];
    setCodGetFileCompany: (company: string, on: boolean) => Promise<void>;
    // Pay By methods whose receipt is courier-collected: the Settle / Record
    // Receipt / Checkout "អ្នកដឹកប្រមូល (COD)" box starts ticked for an order
    // paid by one of them (Sales Setup › Pay By; app_config
    // codPaymentMethods, read by set_order_payment when a save says nothing
    // about the flag). Never saved: a Method named COD, if there is one.
    codPaymentMethods: string[];
    setCodPaymentMethod: (method: string, on: boolean) => Promise<void>;
    salesmen: string[];
    categories: string[];
    pages: string[];
    customerCare: string[];

    addShippingCompany: (name: string) => Promise<void>;
    removeShippingCompany: (name: string) => Promise<void>;
    addSalesman: (name: string) => Promise<void>;
    removeSalesman: (name: string) => Promise<void>;
    addCategory: (name: string) => Promise<void>;
    removeCategory: (name: string) => Promise<void>;
    addPage: (name: string) => Promise<void>;
    removePage: (name: string) => Promise<void>;
    addCustomerCare: (name: string) => Promise<void>;
    removeCustomerCare: (name: string) => Promise<void>;
    // Sales Setup › Delivery Types: the list (defaults until saved) and each
    // courier's type; an order shows its courier's type (deliveryTypes.ts).
    deliveryTypes: string[];
    courierDeliveryTypes: Record<string, string>;
    addDeliveryType: (name: string) => Promise<void>;
    removeDeliveryType: (name: string) => Promise<void>;
    setCourierDeliveryType: (company: string, type: string) => Promise<void>;
    // Sales Setup › Customer Groups: the list, and each customer's group by
    // phone digits (customerGroups.ts); an order shows its phone's group.
    customerGroups: string[];
    customerGroupMembers: Record<string, { group: string; name?: string }>;
    addCustomerGroup: (name: string) => Promise<void>;
    removeCustomerGroup: (name: string) => Promise<void>;
    // group '' takes the phone out of its group; name = the customer's, shown in Sales Setup.
    setCustomerGroup: (phone: string, group: string, name?: string) => Promise<void>;
    // Sales Setup › Price Levels: a percent off for some Customer Groups,
    // filled into Checkout's discount (priceLevels.ts).
    priceLevels: { name: string; pct: number; groups: string[] }[];
    addPriceLevel: (name: string, pct: number) => Promise<void>;
    removePriceLevel: (name: string) => Promise<void>;
    setPriceLevelGroup: (level: string, group: string, on: boolean) => Promise<void>;
    // Sales Setup › Discounts: Checkout's quick-pick presets.
    discountPresets: DiscountPreset[];
    addDiscountPreset: (preset: DiscountPreset) => Promise<void>;
    removeDiscountPreset: (name: string) => Promise<void>;
    // Sales Setup › Rejection Reasons (the defaults until a store edits it).
    rejectionReasons: string[];
    addRejectionReason: (name: string) => Promise<void>;
    removeRejectionReason: (name: string) => Promise<void>;

    // Cities
    cities: string[];
    addCity: (name: string) => Promise<void>;
    removeCity: (name: string) => Promise<void>;

    // Custom districts/communes layered on top of the official data/cambodia.json
    // hierarchy (Sales Setup's Provinces browser) — add a local one, or hide an
    // official one that doesn't apply to this shop.
    customDistricts: CustomDistrict[];
    customCommunes: CustomCommune[];
    removedDistrictCodes: string[];
    removedCommuneCodes: string[];
    addCustomDistrict: (provinceCode: string, name: string) => Promise<void>;
    removeDistrictEntry: (code: string, isCustom: boolean) => Promise<void>;
    addCustomCommune: (districtCode: string, name: string) => Promise<void>;
    removeCommuneEntry: (code: string, isCustom: boolean) => Promise<void>;
    restoreDistrictEntry: (code: string) => Promise<void>;
    restoreCommuneEntry: (code: string) => Promise<void>;

    // Payment Methods
    paymentMethods: string[];
    addPaymentMethod: (name: string) => Promise<void>;
    removePaymentMethod: (name: string) => Promise<void>;

    editingOrder: Sale | null;
    setEditingOrder: (order: Sale | null) => void;

    // Pinned
    pinnedProductIds: string[];
    toggleProductPin: (productId: string) => void;
    pinnedOrderColumns: string[];
    toggleOrderColumnPin: (columnId: string) => void;

    importProducts: (products: any[]) => Promise<void>;
    importOrders: (orders: any[]) => Promise<void>;
    bulkRestockOrders: (orderIds: string[]) => Promise<number>; // resolves to how many orders were restocked (only Returned ones are)
    backupData: () => Promise<void>;
    restoreData: (jsonData: any) => Promise<void>;

    // Authentication
    currentUser: User | null;
    login: (pin: string, userId?: string) => Promise<boolean>;
    logout: () => void;
    hasPermission: (permission: import('./index').Permission) => boolean;

    // Loading State
    isLoading: boolean;

    // Store Config
    storeAddress: string;
    storeName: string;
    logo?: string;
    email: string;
    phone: string;
    telegramBotToken?: string;
    telegramChatId?: string;
    telegramConfigs?: TelegramConfig[];
    timezone: string;
    updateTimezone: (timezone: string) => void;
    taxRate: number;
    updateTaxRate: (rate: number) => void;
    currency: string;
    updateCurrency: (currency: string) => void;
    khrExchangeRate: number;
    // ISO time the shop rate was last changed (null: never, e.g. Romdoul2
    // still on the 4,100 default).
    khrExchangeRateUpdatedAt: string | null;
    updateKhrExchangeRate: (rate: number) => void;
    updateStoreAddress: (address: string) => void; // Keep for backward compatibility or refactor
    updateStoreProfile: (data: { storeName?: string; email?: string; phone?: string; storeAddress?: string; timezone?: string; taxRate?: number; currency?: string; khrExchangeRate?: number; logo?: string; telegramBotToken?: string; telegramChatId?: string }) => Promise<void>;
    // One row per telegram group: commit writes/updates ONE group, remove
    // deletes ONE id — never the whole list from a possibly stale screen.
    commitTelegramGroup: (config: TelegramConfig) => Promise<void>;
    removeTelegramGroup: (id: string) => Promise<void>;

    // Blocked Customers (Scammer Blacklist)
    blockedCustomers: BlockedCustomer[];
    addBlockedCustomer: (customer: BlockedCustomer) => Promise<void>;
    addBlockedCustomers: (customers: BlockedCustomer[]) => Promise<void>;
    removeBlockedCustomer: (phone: string) => void;
    removeBlockedCustomers: (phones: string[]) => void;
    updateBlockedCustomer: (phone: string, updates: Partial<BlockedCustomer>) => void;

    // User & Role Management
    users: User[];
    roles: Role[];
    addUser: (user: Omit<User, 'id'>) => Promise<void>;
    updateUser: (id: string, user: Partial<User>) => Promise<void>;
    deleteUser: (id: string) => Promise<void>;
    addRole: (role: Omit<Role, 'id'>) => Promise<Role>;
    updateRole: (id: string, role: Partial<Role>) => Promise<void>;
    deleteRole: (id: string) => Promise<void>;

    // Purchasing module defaults (stored in the shared app config)
    purchaseSettings: PurchaseSettings;
    updatePurchaseSettings: (settings: PurchaseSettings) => Promise<void>;

    // Wholesale module defaults (stored in the shared app config)
    wholesaleSettings: WholesaleSettings;
    updateWholesaleSettings: (settings: WholesaleSettings) => Promise<void>;

    // Sales Setup › Defaults; '' clears a field.
    salesSettings: SalesSettings;
    updateSalesSetting: (key: keyof SalesSettings, value: string | boolean) => Promise<void>; // false/'' unsets the key (absent = the default)

    // Warehouses
    warehouses: Warehouse[];
    warehouseStock: WarehouseStock[];
    addWarehouse: (warehouse: Omit<Warehouse, 'id' | 'createdAt' | 'updatedAt'>) => Promise<void>;
    updateWarehouse: (id: string, updates: Partial<Warehouse>) => Promise<void>;
    deleteWarehouse: (id: string) => Promise<void>;
    // Warehouses › Default: the warehouse every screen preselects when its own
    // setup has none ('' when unset or the warehouse was deleted).
    defaultWarehouseId: string;
    setDefaultWarehouse: (id: string) => Promise<void>;
    // Warehouses › Move Stock (transfer_warehouse_stock); fromWarehouseId
    // null = Unassigned stock.
    transferWarehouseStock: (input: WarehouseTransferInput) => Promise<void>;
}

// Warehouses › Default (app_config inventorySettings).
export interface InventorySettings {
    defaultWarehouseId?: string;
}

export interface WarehouseTransferInput {
    fromWarehouseId: string | null;
    toWarehouseId: string;
    lines: { productId: string; quantity: number }[];
    date: string; // YYYY-MM-DD, local
    note?: string;
}

export interface Warehouse {
    id: string;
    name: string;
    address?: string;
    contact?: string;
    capacity?: number;
    createdAt?: string;
    updatedAt?: string;
}

export interface WarehouseStock {
    id: string;
    warehouseId: string;
    productId: string;
    quantity: number;
    createdAt?: string;
    updatedAt?: string;
}

// The reasons a stock edit on the Inventory page books (set_product_stock).
export type StockCountReason = 'Count correction' | 'Loss/Damage';

export type StockAdjustmentReason = 'Opening balance' | 'Stock correction' | 'Damaged goods' | 'Expired goods' | 'Theft / loss' | 'Sample / giveaway' | 'Other' | StockCountReason;

export interface StockAdjustmentLine {
    id: string;
    adjustment_id: string;
    product_id: string;
    bin?: string;
    quantity: number;
    unit_cost: number;
    batch?: string;
    created_at?: string;
    // Joined field for UI
    product?: Product;
}

export interface StockAdjustment {
    id: string;
    warehouse_id?: string;
    adjustment_date: string;
    reason: StockAdjustmentReason;
    notes?: string;
    status: 'Draft' | 'Posted';
    created_by?: string;
    created_at?: string;
    // Joined field for UI
    lines?: StockAdjustmentLine[];
}


export type Permission =
    | 'view_dashboard'
    | 'process_sales'
    | 'manage_inventory'
    | 'view_reports'
    | 'manage_settings'
    | 'manage_users'
    | 'manage_orders'
    | 'create_orders'
    | 'view_orders'
    | 'view_inventory_stock'
    | 'manage_income_expense'
    | 'manage_attendance'
    | 'manage_payroll'
    | 'manage_hr'
    | 'manage_crm'
    | 'manage_procurement'
    | 'manage_accounting'
    | 'use_checkbox'
    | 'restock_orders'
    // Backup / Restore / Migrate (Settings > Database). Deliberately separate
    // from manage_settings: front-line roles may manage store settings without
    // being able to download or overwrite the whole database (SEC-4). Admins
    // always have it (hasPermission hardcodes the admin role), so existing
    // stores need no config change.
    | 'manage_database';

// Canonical runtime list of every permission. Keep in sync with the Permission union
// above. The `satisfies` check makes TypeScript flag any value that isn't a valid
// Permission, so a typo here fails the build.
export const ALL_PERMISSIONS = [
    'view_dashboard', 'process_sales', 'manage_inventory', 'view_reports', 'manage_settings',
    'manage_users', 'manage_orders', 'create_orders', 'view_orders', 'view_inventory_stock',
    'manage_income_expense', 'manage_attendance', 'manage_payroll', 'manage_hr', 'manage_crm',
    'manage_procurement', 'manage_accounting', 'use_checkbox', 'restock_orders', 'manage_database',
] satisfies Permission[];

export interface Role {
    id: string;
    name: string;
    description: string;
    permissions: Permission[];
}

export interface User {
    id: string;
    name: string;
    email: string;
    roleId: string;
    // Write-only from the client's perspective: set/changed via User Management,
    // verified via the check_pin RPC, never read back from the database.
    pin?: string;
    avatar?: string;
    baseSalary?: number;
    dailyTarget?: number;
    weeklyTarget?: number;
    monthlyTarget?: number;
}

// ==========================================
// ERP: Accounting & Finance Types
// ==========================================
export interface ChartOfAccount {
    id: string;
    account_code: string;
    account_name: string;
    account_type: 'Asset' | 'Liability' | 'Equity' | 'Revenue' | 'Expense';
    // Optional sub-category shown next to the name (e.g. Current Asset).
    // Needs migrations/add_account_subtype.sql on the instance.
    sub_type?: string | null;
    description?: string;
    is_active: boolean;
    created_at?: string;
}

// ── Purchasing setup (defaults for new buy-side documents) ────────────────
// Kept simple — Wholesale Setup's own payment terms reuse this exact shape
// (WholesaleSettings.paymentTerms), so it's not the place to add the richer
// code/fallsDueType/active fields Purchase Setup's own terms need; see
// PurchasePaymentTerm below for that.
export interface PurchaseTermPreset {
    name: string;
    days: number;
}

export type FallsDueType = 'receipt' | 'net' | 'eom' | 'eom_plus';

// Purchase Setup's own named terms — richer than PurchaseTermPreset (a code,
// a falls-due TYPE rather than just days, an active flag).
export interface PurchasePaymentTerm {
    code: string;
    name: string;
    fallsDueType: FallsDueType;
    days?: number; // used by 'net' and 'eom_plus'
    active: boolean;
}

// One unpaid supplier invoice carried over from a previous system. Loading it
// creates a real Received purchase_orders row (so it shows up in Supplier
// Bills / Accounts Payable / Purchase Dashboard exactly like any other bill)
// — purchase_order_id links back to that row once loaded.
export interface PurchaseOpeningBalance {
    supplier_id: string;
    purchase_order_id?: string;
    invoice_number: string;
    bill_date: string; // YYYY-MM-DD
    due_date: string;  // YYYY-MM-DD
    amount: number;
    as_of: string;     // YYYY-MM-DD — the date the balances were loaded as of
    offset_account_id?: string;
}

export interface PurchaseSettings {
    vatRate?: number;               // percent
    paymentTermsDays?: number;      // default days until a PO's payment is due
    overReceiptTolerance?: number;  // percent over the ordered quantity a delivery may contain
    defaultWarehouseId?: string;
    defaultPaymentAccountId?: string; // chart_of_accounts id (bank or cash)
    numbering?: {
        requests?: string;
        orders?: string;
        bills?: string;
        payments?: string;
        payRequests?: string;
        opening?: string;
    };
    paymentTerms?: PurchasePaymentTerm[];
    apOpeningBalances?: PurchaseOpeningBalance[];
}

// ── Wholesale setup (defaults for new sell-side documents) ────────────────
export interface WholesaleOpeningBalance {
    customer_id: string;
    amount: number;
    as_of?: string; // YYYY-MM-DD
}

// Sales Setup › Defaults (app_config salesSettings). Each field saves on its
// own (merge / unsetKeys), so editing one never reverts another.
export interface SalesSettings {
    // The cash/bank account retail receipts, deposits and delivery fees go to
    // when nobody picks one: USD, and riel for KHR payments.
    defaultDepositAccountId?: string;
    defaultDepositAccountIdKhr?: string;
    // Sales Setup › Sales Payment › Account by Pay Status: a Deposit, a Paid
    // settlement or a PdFee delivery fee can each book to its own account
    // (USD and riel separately); empty falls back to the defaults above —
    // utils/cashBankAccounts depositDefaultFor(status).
    statusAccountDeposit?: string;
    statusAccountDepositKhr?: string;
    statusAccountPaid?: string;
    statusAccountPaidKhr?: string;
    statusAccountPdFee?: string;
    statusAccountPdFeeKhr?: string;
    // Collected / Get File book a COD receivable, never cash/bank. This
    // picks WHICH receivable Collected opens on (1210 courier / 1220
    // deliveryman): the Collected popup's "Money held by" defaults from it
    // for orders with no stored holder — utils/cashBankAccounts
    // defaultCodHolderFor. Get File bookings stay on the courier's 1210.
    statusAccountCollected?: string;
    // true: Collected is a plain tracking status again — no "Money held by"
    // popup, no COD receipt, no journal entry; the money books once, when
    // the order turns Paid (the pre-Collected-booking behavior). The server
    // twin is wp_internal.op_collected_books_cod; orders booked before the
    // switch keep their receipts and settle the booked way.
    collectedStatusOnly?: boolean;
    // Days a new quotation stays valid (CRM › Quotations pre-fills its
    // Valid until); a whole number 1–365 as text, see quotationValidity.ts.
    quotationValidityDays?: string;
    // The message Order Details › Copy payment request fills from an order
    // ({name}, {due}, …); absent = the default, see paymentRequest.ts.
    paymentRequestMessage?: string;
}

export interface WholesaleSettings {
    vatRate?: number;              // percent
    paymentTermsDays?: number;     // default days until a wholesale order's payment is due
    defaultWarehouseId?: string;
    defaultPaymentAccountId?: string; // chart_of_accounts id (bank or cash)
    numbering?: {
        orders?: string;
        receipts?: string;
        opening?: string;
    };
    paymentTerms?: PurchaseTermPreset[];
    arOpeningBalances?: WholesaleOpeningBalance[];
}

export interface JournalEntryLine {
    id?: string;
    journal_entry_id?: string;
    account_id: string;
    debit: number;
    credit: number;
    // Optional per-line note (migrations/add_journal_entry_line_description.sql).
    description?: string;
    created_at?: string;
    // Joined field for UI convenience
    account?: ChartOfAccount;
}

export interface JournalEntry {
    id: string;
    date: string; // YYYY-MM-DD
    description?: string;
    reference_id?: string;
    // Human-readable display ID (JE-{globalSeq}-{TYPE}-{YYYYMMDD}-{dailySeq});
    // additive to reference_id, needs migrations/add_journal_entry_number.sql.
    // Older rows simply don't have one — see src/utils/journalEntryNumber.ts.
    entry_number?: string;
    // Posted (final) or Draft; needs migrations/add_entry_status.sql.
    status?: string;
    created_at?: string;
    // Riel (KHR) payment: the riel amount entered and the rate used
    // (migrations/add_khr_currency.sql). NULL/absent = USD.
    currency?: MoneyCurrency | null;
    original_amount?: number | null;
    exchange_rate?: number | null;
    lines?: JournalEntryLine[];
}

// ==========================================
// ERP: Procurement Types
// ==========================================
export interface Supplier {
    id: string;
    name: string;
    contact_name?: string;
    email?: string;
    phone?: string;
    address?: string;
    tax_id?: string;
    is_active: boolean;
    created_at?: string;
}

export interface PurchaseOrderItem {
    id?: string;
    purchase_order_id?: string;
    product_id: string;
    quantity: number;
    unit_price: number;
    created_at?: string;
    // Joined field for UI
    product?: Product;
}

export interface PurchaseOrder {
    id: string;
    supplier_id: string;
    order_date: string;
    expected_delivery_date?: string;
    status: 'Draft' | 'Sent' | 'Received' | 'Cancelled';
    total_amount: number;
    payment_status?: 'Unpaid' | 'Partial' | 'Paid';
    amount_paid?: number;
    payment_due_date?: string;
    invoice_number?: string;
    bill_date?: string | null; // YYYY-MM-DD, when the delivery was billed (needs migrations/add_purchase_order_bill_date.sql)
    // What the supplier has credited off this bill for returned goods
    // (migrations/add_purchase_returns.sql) — every balance reads
    // total - returned - paid (utils/poMoney.ts). Absent before the migration.
    returned_amount?: number;
    notes?: string;
    created_at?: string;
    // Joined fields for UI
    supplier?: Supplier;
    items?: PurchaseOrderItem[];
    payments?: { payment_date?: string }[];
}

export interface SupplierPayment {
    id: string;
    purchase_order_id: string;
    supplier_id: string;
    amount: number;
    payment_date: string;
    payment_method?: string;
    notes?: string;
    paid_from_account_id?: string; // chart-of-accounts cash/bank account (migrations/add_supplier_payment_account.sql)
    created_at?: string;
    // Riel (KHR) payment: the riel amount entered and the rate used
    // (migrations/add_khr_currency.sql). NULL/absent = USD.
    currency?: MoneyCurrency | null;
    original_amount?: number | null;
    exchange_rate?: number | null;
    // Joined field for UI
    supplier?: Supplier;
}

// ==========================================
// Wholesale Orders (customer credit sales) — mirror of Purchase Orders
// ==========================================
export interface WholesaleOrderItem {
    id?: string;
    wholesale_order_id?: string;
    product_id: string;
    product_name?: string;
    quantity: number;
    unit_price: number;
    created_at?: string;
}

export interface CustomerPayment {
    id: string;
    wholesale_order_id: string;
    amount: number;
    payment_date: string;
    payment_method?: string;
    notes?: string;
    received_in_account_id?: string; // chart-of-accounts cash/bank account (migrations/add_customer_payment_account.sql)
    created_at?: string;
    // Riel (KHR) payment: the riel amount entered and the rate used
    // (migrations/add_khr_currency.sql). NULL/absent = USD.
    currency?: MoneyCurrency | null;
    original_amount?: number | null;
    exchange_rate?: number | null;
    // Joined field for UI (Wholesale Payments) — wholesale_orders has no
    // direct customer FK, customer_name/invoice_number live on the order.
    wholesale_order?: WholesaleOrder;
}

export interface WholesaleCustomer {
    id: string;
    name: string;
    contact_name?: string;
    email?: string;
    phone?: string;
    address?: string;
    note?: string;
    is_active: boolean;
    created_at?: string;
}

export interface WholesaleOrder {
    id: string;
    invoice_number?: string;
    customer_name: string;
    customer_phone?: string;
    warehouse_id?: string;
    order_date: string;
    due_date?: string;
    status: 'Open' | 'Delivered' | 'Cancelled';
    total_amount: number;
    amount_paid?: number;
    payment_status?: 'Unpaid' | 'Partial' | 'Paid';
    notes?: string;
    created_by?: string;
    created_at?: string;
    // Joined for UI
    items?: WholesaleOrderItem[];
    payments?: CustomerPayment[];
}

// ==========================================
// CRM Types
// ==========================================
export interface Lead {
    id: string;
    name: string;
    company_name?: string;
    email?: string;
    phone?: string;
    status: 'New' | 'Contacted' | 'Qualified' | 'Proposal Sent' | 'Won' | 'Lost';
    source?: string;
    assigned_to?: string;
    notes?: string;
    created_at?: string;
}

export interface Interaction {
    id: string;
    lead_id?: string;
    type: 'Call' | 'Email' | 'Meeting';
    date: string;
    notes?: string;
    performed_by?: string;
    created_at?: string;
    // Joined for UI
    lead?: Lead;
}

export interface QuotationItem {
    name: string;
    quantity: number;
    unit_price: number;
}

export interface Quotation {
    id: string;
    lead_id?: string;
    total_amount: number;
    status: 'Draft' | 'Sent' | 'Accepted' | 'Rejected';
    valid_until?: string;
    items: QuotationItem[];
    created_at?: string;
    // Joined for UI
    lead?: Lead;
}

// ==========================================
// ERP: HR & Payroll Types
// ==========================================
export interface Employee {
    id: string;
    first_name: string;
    last_name: string;
    email?: string;
    phone?: string;
    department?: string;
    position?: string;
    hire_date?: string;
    base_salary: number;
    status: string;
    created_at?: string;
}

export interface LeaveRequest {
    id: string;
    employee_id: string;
    leave_type: string;
    start_date: string;
    end_date: string;
    status: string;
    reason?: string;
    created_at?: string;
    // Joined field for UI
    employee?: Employee;
}

export interface PayrollRun {
    id: string;
    employee_id: string;
    month: string;
    base_pay: number;
    bonus: number;
    deductions: number;
    net_pay: number;
    payment_status: string;
    payment_date?: string;
    created_at?: string;
    // Joined field for UI
    employee?: Employee;
}
