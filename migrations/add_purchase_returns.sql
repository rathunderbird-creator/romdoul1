-- Account Payable › Return: send goods from a RECEIVED purchase order back
-- to the supplier and settle that part of the bill by the returned goods
-- instead of money (a debit note). One call does, in one transaction, what
-- used to take four manual steps (SA01266, 2026-12-01):
--   * the returned units leave stock — THIS order's FIFO layers first (they
--     carry receipt_ref 'PO-<id>' since the receive), then oldest-first;
--   * one Draft ledger entry books Dr Accounts Payable (what the supplier
--     credits off the bill) / Cr Inventory (the layers' cost), any
--     difference against Cost of Goods Sold — no Owner Capital pass-through;
--   * the order's returned_amount grows, so every balance in the app
--     (Account Payable, Supplier Bills, dashboards) owes less. The PO's
--     total_amount and items stay as delivered: they are the record of what
--     arrived, and the PO form's received-order guard depends on that.
--
-- Run AFTER the FIFO files on an instance (same rule as the packs); until it
-- is run, the Return button answers with a message naming this file. Safe to
-- re-run. Romdoul2/3 take it at their FIFO go-live.
--
-- Tables also live in migrations/full_schema.sql for fresh installs.

DO $$
BEGIN
    IF to_regprocedure('wp_internal.fifo_consume(text,integer,text,text,text)') IS NULL THEN
        RAISE EXCEPTION 'Run migrations/add_fifo_costing.sql first, then migrations/fifo_rebuild_pool.sql, then this file.';
    END IF;
END $$;

ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS returned_amount NUMERIC NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS purchase_returns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    purchase_order_id UUID NOT NULL,
    supplier_id TEXT,
    return_date DATE NOT NULL DEFAULT CURRENT_DATE,
    notes TEXT,
    -- What the supplier credits off the bill, and what the removed layers
    -- cost (they differ when older stock went back, or at a negotiated
    -- credit price) — the ledger entry's two sides.
    credit_amount NUMERIC NOT NULL DEFAULT 0,
    cost_amount NUMERIC NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Posted',
    created_by TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_return_lines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    return_id UUID NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    product_name TEXT,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    -- unit_price: the supplier's credit per unit; unit_cost: the consumed
    -- layers' average cost, written at post time.
    unit_price NUMERIC NOT NULL DEFAULT 0,
    unit_cost NUMERIC NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_purchase_returns_po ON purchase_returns(purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_return ON purchase_return_lines(return_id);

-- Match the rest of the app (RLS disabled). The app only reads these tables;
-- every write goes through the function below.
ALTER TABLE purchase_returns DISABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_return_lines DISABLE ROW LEVEL SECURITY;

-- Returns p_lines ([{product_id, quantity, unit_price?}, ...]) of the
-- received order p_po_id to its supplier. unit_price (the credit per unit)
-- defaults to the PO line's own price. p_warehouse_id: the warehouse the
-- goods leave (its row is only touched when it exists, the Adjust Stock
-- rule). Refused: an order not Received, a product not on the order,
-- returning more than the order delivered (minus earlier returns), more
-- than is in stock, or a credit above what is still owed on the bill.
--
-- p_session: the SEC-1 session (migrations/add_session_guards.sql). When
-- that file has been run the caller needs manage_procurement — the same
-- permission as paying the bill; before it, the call is let through like
-- every other pack function.
--
-- Returns {"return_id", "credit", "cost", "ledger": "booked"|"no_accounts"}.
CREATE OR REPLACE FUNCTION return_to_supplier(
    p_po_id UUID, p_lines JSONB,
    p_warehouse_id TEXT DEFAULT NULL, p_date DATE DEFAULT CURRENT_DATE,
    p_notes TEXT DEFAULT NULL, p_by TEXT DEFAULT NULL,
    p_session JSONB DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    po purchase_orders%ROWTYPE;
    v_supplier TEXT;
    v_wh TEXT := NULLIF(btrim(COALESCE(p_warehouse_id, '')), '');
    v_date DATE := COALESCE(p_date, CURRENT_DATE);
    v_dup TEXT;
    v_bad TEXT := '';
    v_return UUID;
    v_line UUID;
    v_credit NUMERIC := 0;
    v_cost NUMERIC := 0;
    v_owed NUMERIC;
    v_found INTEGER;
    v_line_cost NUMERIC;
    v_unit NUMERIC;
    v_ws_qty NUMERIC;
    v_ap UUID;
    v_inventory UUID;
    v_plug UUID;
    v_plug_amt NUMERIC;
    v_ymd TEXT;
    v_global INT;
    v_daily INT;
    v_number TEXT;
    v_entry UUID;
    r RECORD;
BEGIN
    IF to_regprocedure('sg_internal.sg_check(jsonb,text[],text)') IS NOT NULL THEN
        PERFORM sg_internal.sg_check(p_session, ARRAY['manage_procurement'], 'return goods to a supplier');
    END IF;

    SELECT * INTO po FROM purchase_orders WHERE id = p_po_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This purchase order no longer exists.';
    END IF;
    IF po.status <> 'Received' THEN
        RAISE EXCEPTION 'Only a received purchase order can be returned to the supplier.';
    END IF;
    SELECT name INTO v_supplier FROM suppliers WHERE id = po.supplier_id;

    IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
        RAISE EXCEPTION 'Add at least one product to return.';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
               WHERE NULLIF(btrim(COALESCE(l.product_id, '')), '') IS NULL) THEN
        RAISE EXCEPTION 'Every line needs a product.';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
               WHERE l.quantity IS NULL OR l.quantity <= 0 OR l.quantity <> trunc(l.quantity)) THEN
        RAISE EXCEPTION 'Quantities must be whole numbers above zero.';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
               WHERE l.unit_price IS NOT NULL AND l.unit_price < 0) THEN
        RAISE EXCEPTION 'A credit price cannot be negative.';
    END IF;
    SELECT l.product_id INTO v_dup
      FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
     GROUP BY l.product_id HAVING count(*) > 1 LIMIT 1;
    IF v_dup IS NOT NULL THEN
        RAISE EXCEPTION 'A product is on more than one line. Combine them into one line.';
    END IF;

    -- Lock the products (fixed order — the adjustment/transfer rule), then
    -- check every line before anything changes. ordered: what this PO
    -- delivered per product (a Received order is the record of what
    -- arrived); already: what earlier returns of this PO took back.
    PERFORM 1 FROM products
     WHERE id IN (SELECT l.product_id FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC))
     ORDER BY id FOR UPDATE;
    FOR r IN
        WITH lines AS (
            SELECT l.product_id, l.quantity::INTEGER AS qty, l.unit_price
              FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
        ), ordered AS (
            SELECT product_id, sum(COALESCE(quantity, 0)) AS qty,
                   sum(COALESCE(quantity, 0) * COALESCE(unit_price, 0)) AS value
              FROM purchase_order_items
             WHERE purchase_order_id = p_po_id AND product_id IS NOT NULL
             GROUP BY product_id
        ), already AS (
            SELECT rl.product_id, sum(rl.quantity) AS qty
              FROM purchase_return_lines rl
              JOIN purchase_returns pr ON pr.id = rl.return_id
             WHERE pr.purchase_order_id = p_po_id
             GROUP BY rl.product_id
        )
        SELECT li.product_id, li.qty, li.unit_price, p.name, COALESCE(p.stock, 0) AS stock,
               o.qty AS ordered_qty, COALESCE(a.qty, 0) AS returned_qty,
               CASE WHEN o.qty > 0 THEN round(o.value / o.qty, 4) ELSE 0 END AS po_price
          FROM lines li
          LEFT JOIN products p ON p.id = li.product_id
          LEFT JOIN ordered o ON o.product_id = li.product_id
          LEFT JOIN already a ON a.product_id = li.product_id
         ORDER BY li.product_id
    LOOP
        IF r.name IS NULL THEN
            v_bad := v_bad || format('%s: no longer exists; ', r.product_id);
        ELSIF r.ordered_qty IS NULL THEN
            v_bad := v_bad || format('%s: not on this purchase order; ', r.name);
        ELSIF r.qty > r.ordered_qty - r.returned_qty THEN
            v_bad := v_bad || format('%s: returning %s, this order delivered %s and %s already went back; ',
                                     r.name, r.qty, r.ordered_qty, r.returned_qty);
        ELSIF r.qty > r.stock THEN
            v_bad := v_bad || format('%s: returning %s, only %s in stock; ', r.name, r.qty, r.stock);
        END IF;
        IF v_wh IS NOT NULL THEN
            SELECT quantity INTO v_ws_qty FROM warehouse_stock
             WHERE warehouse_id::TEXT = v_wh AND product_id = r.product_id FOR UPDATE;
            IF FOUND AND COALESCE(v_ws_qty, 0) < r.qty THEN
                v_bad := v_bad || format('%s: returning %s, only %s in this warehouse; ',
                                         COALESCE(r.name, r.product_id), r.qty, COALESCE(v_ws_qty, 0));
            END IF;
        END IF;
        v_credit := v_credit + round(r.qty * COALESCE(r.unit_price, r.po_price), 2);
    END LOOP;
    IF v_bad <> '' THEN
        RAISE EXCEPTION 'This return cannot be saved. %', rtrim(v_bad, '; ');
    END IF;

    -- The supplier can only credit what is still owed on this bill. A fully
    -- paid order has nothing left to offset: that is a cash refund, not a
    -- return against the payable.
    v_owed := round(COALESCE(po.total_amount, 0) - COALESCE(po.returned_amount, 0) - COALESCE(po.amount_paid, 0), 2);
    IF v_credit > v_owed + 0.005 THEN
        RAISE EXCEPTION 'This return credits $% but only $% is still owed on this bill. For the part already paid, settle with the supplier as a refund instead.',
            to_char(v_credit, 'FM999999999990.00'), to_char(GREATEST(v_owed, 0), 'FM999999999990.00');
    END IF;

    INSERT INTO purchase_returns (purchase_order_id, supplier_id, return_date, notes, created_by)
    VALUES (p_po_id, po.supplier_id, v_date, NULLIF(btrim(COALESCE(p_notes, '')), ''), NULLIF(p_by, ''))
    RETURNING id INTO v_return;

    FOR r IN
        WITH lines AS (
            SELECT l.product_id, l.quantity::INTEGER AS qty, l.unit_price
              FROM jsonb_to_recordset(p_lines) AS l(product_id TEXT, quantity NUMERIC, unit_price NUMERIC)
        ), ordered AS (
            SELECT product_id, sum(COALESCE(quantity, 0)) AS qty,
                   sum(COALESCE(quantity, 0) * COALESCE(unit_price, 0)) AS value
              FROM purchase_order_items
             WHERE purchase_order_id = p_po_id AND product_id IS NOT NULL
             GROUP BY product_id
        )
        SELECT li.product_id, li.qty, p.name,
               COALESCE(li.unit_price, CASE WHEN o.qty > 0 THEN round(o.value / o.qty, 4) ELSE 0 END) AS price
          FROM lines li
          JOIN products p ON p.id = li.product_id
          LEFT JOIN ordered o ON o.product_id = li.product_id
         ORDER BY li.product_id
    LOOP
        v_line := gen_random_uuid();

        -- The returned units leave the pool: this order's own layers first
        -- (the goods going back are the goods it delivered), then oldest.
        -- They are written off for good — a supplier return never comes back.
        WITH picked AS (
            SELECT ii.id FROM inventory_items ii
             WHERE ii.product_id = r.product_id AND ii.status = 'in_stock'
             ORDER BY (ii.receipt_ref = 'PO-' || p_po_id) DESC, ii.received_at, ii.id
             LIMIT r.qty
               FOR NO KEY UPDATE
        ), taken AS (
            UPDATE inventory_items i
               SET status = 'written_off', consumer_kind = 'adjustment',
                   consumer_id = 'PORET-' || v_return, consumer_line_id = v_line::TEXT,
                   consumed_at = now()
              FROM picked WHERE i.id = picked.id
            RETURNING i.cost_of_purchase
        )
        SELECT count(*)::int, COALESCE(sum(COALESCE(taken.cost_of_purchase, 0)), 0)
          INTO v_found, v_line_cost
          FROM taken;
        IF v_found < r.qty THEN
            -- Stock said the units exist but the pool is short (a product
            -- mismatch state): cost the missing ones at the fallback, the
            -- fifo_consume rule, so the entry still balances.
            v_line_cost := v_line_cost + (r.qty - v_found) * wp_internal.fifo_fallback_cost(r.product_id);
        END IF;
        v_unit := round(v_line_cost / r.qty, 4);
        v_cost := v_cost + v_line_cost;

        UPDATE products SET stock = COALESCE(stock, 0) - r.qty WHERE id = r.product_id;
        IF v_wh IS NOT NULL THEN
            UPDATE warehouse_stock SET quantity = COALESCE(quantity, 0) - r.qty
             WHERE warehouse_id::TEXT = v_wh AND product_id = r.product_id;
        END IF;

        INSERT INTO purchase_return_lines (id, return_id, product_id, product_name, quantity, unit_price, unit_cost)
        VALUES (v_line, v_return, r.product_id, r.name, r.qty, r.price, v_unit);

        INSERT INTO stock_movements (product_id, product_name, type, quantity, unit_price, unit_cost, source, reason,
                                     reference_id, supplier, note, movement_date, created_by, warehouse_id)
        VALUES (r.product_id, COALESCE(r.name, ''), 'out', r.qty, r.price, v_unit, 'Purchase Return', 'Return to supplier',
                'PORET-' || v_return, COALESCE(v_supplier, ''), COALESCE(p_notes, ''), v_date, p_by, v_wh);
    END LOOP;

    v_credit := round(v_credit, 2);
    v_cost := round(v_cost, 2);
    UPDATE purchase_returns SET credit_amount = v_credit, cost_amount = v_cost WHERE id = v_return;

    -- The bill owes less; the status follows what is left of the effective
    -- total (total - returned). The payment pack's own recompute does not
    -- know returned_amount yet, so the app re-checks after each payment.
    UPDATE purchase_orders
       SET returned_amount = round(COALESCE(returned_amount, 0) + v_credit, 2),
           payment_status = CASE
               WHEN COALESCE(total_amount, 0) - round(COALESCE(returned_amount, 0) + v_credit, 2) <= COALESCE(amount_paid, 0) + 0.005
                    AND COALESCE(total_amount, 0) > 0 THEN 'Paid'
               WHEN COALESCE(amount_paid, 0) > 0 THEN 'Partial'
               ELSE 'Unpaid' END
     WHERE id = p_po_id;

    -- The debit note, Draft like every auto-posted entry: Dr Accounts
    -- Payable at the credit, Cr Inventory at the layers' cost, any
    -- difference against COGS (Equity when no expense account exists).
    v_ap := (SELECT id FROM chart_of_accounts
              WHERE is_active AND (account_code = '2000' OR (account_type = 'Liability' AND account_name ~* 'payable'))
              ORDER BY (account_code = '2000') DESC LIMIT 1);
    v_inventory := (SELECT id FROM chart_of_accounts
                     WHERE is_active AND (account_code = '1300' OR (account_type = 'Asset' AND account_name ~* '(inventor|stock)'))
                     ORDER BY (account_code = '1300') DESC LIMIT 1);
    IF v_ap IS NULL OR v_inventory IS NULL THEN
        RETURN jsonb_build_object('return_id', v_return, 'credit', v_credit, 'cost', v_cost, 'ledger', 'no_accounts');
    END IF;
    v_plug_amt := round(v_credit - v_cost, 2);
    IF v_plug_amt <> 0 THEN
        v_plug := (SELECT id FROM chart_of_accounts
                    WHERE is_active AND (account_code = '5000' OR account_type = 'Expense')
                    ORDER BY (account_code = '5000') DESC, (account_name ~* '(cost of goods|cogs)') DESC LIMIT 1);
        IF v_plug IS NULL THEN
            v_plug := (SELECT id FROM chart_of_accounts
                        WHERE is_active AND (account_code = '3000' OR account_type = 'Equity')
                        ORDER BY (account_code = '3000') DESC LIMIT 1);
        END IF;
        IF v_plug IS NULL THEN
            RETURN jsonb_build_object('return_id', v_return, 'credit', v_credit, 'cost', v_cost, 'ledger', 'no_accounts');
        END IF;
    END IF;

    v_ymd := to_char(v_date, 'YYYYMMDD');
    SELECT count(*) + 1 INTO v_global FROM journal_entries;
    SELECT count(*) + 1 INTO v_daily FROM journal_entries WHERE entry_number LIKE 'JE-%-PRT-' || v_ymd || '-%';
    v_number := 'JE-' || v_global || '-PRT-' || v_ymd || '-' || lpad(v_daily::TEXT, 3, '0');

    INSERT INTO journal_entries (date, description, reference_id, status, entry_number)
    VALUES (v_date,
            'Purchase return - ' || regexp_replace(v_number, '^JE-\d+-', '') || ' — ' || COALESCE(v_supplier, 'supplier')
            || COALESCE(' · ' || NULLIF(po.invoice_number, ''), ''),
            'PORET-' || v_return, 'Draft', v_number)
    RETURNING id INTO v_entry;

    INSERT INTO journal_entry_lines (journal_entry_id, account_id, debit, credit, description) VALUES
        (v_entry, v_ap, v_credit, 0, 'Goods returned to supplier'),
        (v_entry, v_inventory, 0, v_cost, 'Cost of goods returned to supplier');
    IF v_plug_amt > 0 THEN
        INSERT INTO journal_entry_lines (journal_entry_id, account_id, debit, credit, description)
        VALUES (v_entry, v_plug, 0, v_plug_amt, 'Return credit above the goods'' cost');
    ELSIF v_plug_amt < 0 THEN
        INSERT INTO journal_entry_lines (journal_entry_id, account_id, debit, credit, description)
        VALUES (v_entry, v_plug, -v_plug_amt, 0, 'Goods'' cost above the return credit');
    END IF;

    RETURN jsonb_build_object('return_id', v_return, 'credit', v_credit, 'cost', v_cost, 'ledger', 'booked');
END;
$$;

GRANT SELECT ON purchase_returns, purchase_return_lines TO anon, authenticated;
GRANT EXECUTE ON FUNCTION return_to_supplier(UUID, JSONB, TEXT, DATE, TEXT, TEXT, JSONB) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
