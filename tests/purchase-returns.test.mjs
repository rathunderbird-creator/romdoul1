// PGlite test of Account Payable › Return (migrations/add_purchase_returns.sql)
// on the real stack in deploy order (tests/fifo-test-db.mjs) and the live
// column types:
//   * the file is re-runnable;
//   * a return takes THIS purchase order's FIFO layers first (not older,
//     cheaper stock), lowers products.stock, books a Draft entry of
//     Dr Accounts Payable / Cr Inventory (difference against 5000), and
//     grows the PO's returned_amount — the FIFO check stays at variance 0;
//   * the payment status follows total - returned - paid;
//   * every refusal (not received, not on the order, more than delivered,
//     more than in stock, credit above what is owed, bad quantities)
//     changes nothing at all.
// See tests/README.md for how to run it.
import { makeDb, harness, mig, strip } from './fifo-test-db.mjs';

const db = await makeDb();
const { q, one, num, near, check, errOf, acct, seedLayers, checkBalanced, done } = harness(db);

await db.exec(strip(mig('add_purchase_returns.sql')));
await db.exec(strip(mig('add_purchase_returns.sql')));
check('add_purchase_returns.sql runs twice', true);

// ── Seed: a supplier, a product with OLD cheap layers plus a received PO's
// own layers (receipt_ref 'PO-<id>', what receive_purchase_order writes). ──
const SUP = (await one(`INSERT INTO suppliers (name) VALUES ('HOT GAME') RETURNING id`)).id;
await q(`INSERT INTO products (id, name, price, stock) VALUES ('p1', 'Speaker', 10, 0), ('p2', 'Cable', 2, 0)`);
await seedLayers('p1', 4, 3, '2026-01-02', 'OLD');
const PO = (await one(`INSERT INTO purchase_orders (supplier_id, order_date, status, total_amount, amount_paid, invoice_number)
                       VALUES ($1, '2026-02-01', 'Received', 50, 0, 'SA01266') RETURNING id`, [SUP])).id;
await q(`INSERT INTO purchase_order_items (purchase_order_id, product_id, quantity, unit_price) VALUES ($1, 'p1', 10, 5)`, [PO]);
await seedLayers('p1', 10, 5, '2026-02-01', 'PO-' + PO);
// p2 exists but is NOT on the PO.
await seedLayers('p2', 5, 1, '2026-01-02', 'OLD');

const W = (await one(`INSERT INTO warehouses (name) VALUES ('Main') RETURNING id`)).id;
await q(`INSERT INTO warehouse_stock (warehouse_id, product_id, quantity) VALUES ($1, 'p1', 14)`, [W]);

const ret = (lines, opts = {}) =>
    q(`SELECT return_to_supplier($1, $2::jsonb, $3, $4, $5, 'tester') AS r`,
      [PO, JSON.stringify(lines), opts.warehouse ?? W, opts.date ?? '2026-12-01', opts.notes ?? null]);
const retErr = (lines, opts = {}) =>
    errOf(`SELECT return_to_supplier($1, $2::jsonb, $3, $4, NULL, 'tester')`,
          [opts.po ?? PO, JSON.stringify(lines), opts.warehouse ?? W, opts.date ?? '2026-12-01']);
const po = async () => one(`SELECT total_amount, amount_paid, returned_amount, payment_status FROM purchase_orders WHERE id = $1`, [PO]);
const stockOf = async p => num((await one(`SELECT stock FROM products WHERE id = $1`, [p])).stock);
const snapshot = async () => JSON.stringify({
    po: await po(),
    stock: (await q(`SELECT id, stock FROM products ORDER BY id`)).rows,
    rets: num((await one(`SELECT count(*) AS n FROM purchase_returns`)).n),
    je: num((await one(`SELECT count(*) AS n FROM journal_entries`)).n),
});

// ── 1. A plain return: 2 units at the PO's own price. ──
const r1 = (await ret([{ product_id: 'p1', quantity: 2 }], { notes: 'faulty' })).rows[0].r;
check('return 1: credit 10, cost 10 (the PO layers, not the old $3 ones), booked',
    near(r1.credit, 10) && near(r1.cost, 10) && r1.ledger === 'booked', r1);
check('return 1: stock down to 12', (await stockOf('p1')) === 12);
check('return 1: warehouse row down to 12',
    num((await one(`SELECT quantity FROM warehouse_stock WHERE warehouse_id::TEXT = $1 AND product_id = 'p1'`, [W])).quantity) === 12);
const taken1 = (await q(`SELECT receipt_ref, cost_of_purchase FROM inventory_items
                          WHERE status = 'written_off' AND consumer_id = 'PORET-' || $1 ORDER BY id`, [r1.return_id])).rows;
check('return 1: both written-off units are this PO\'s own layers at $5',
    taken1.length === 2 && taken1.every(x => x.receipt_ref === 'PO-' + PO && near(x.cost_of_purchase, 5)), taken1);
const je1 = await one(`SELECT e.id, e.status, e.entry_number FROM journal_entries e WHERE e.reference_id = 'PORET-' || $1`, [r1.return_id]);
check('return 1: Draft PRT entry', je1 && je1.status === 'Draft' && /-PRT-20261201-001$/.test(je1.entry_number), je1);
const lines1 = (await q(`SELECT a.account_code, l.debit, l.credit FROM journal_entry_lines l
                          JOIN chart_of_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.account_code`, [je1.id])).rows;
check('return 1: Dr 2000 10 / Cr 1300 10, no plug line',
    lines1.length === 2
    && lines1[0].account_code === '1300' && near(lines1[0].credit, 10)
    && lines1[1].account_code === '2000' && near(lines1[1].debit, 10), lines1);
let p = await po();
check('return 1: returned_amount 10, still Unpaid', near(p.returned_amount, 10) && p.payment_status === 'Unpaid', p);
const hdr1 = await one(`SELECT supplier_id, notes, credit_amount, cost_amount, status FROM purchase_returns WHERE id = $1`, [r1.return_id]);
check('return 1: header stored Posted with the note',
    String(hdr1.supplier_id) === String(SUP) && hdr1.notes === 'faulty' && near(hdr1.credit_amount, 10) && near(hdr1.cost_amount, 10) && hdr1.status === 'Posted', hdr1);
await checkBalanced('after return 1');

// ── 2. A negotiated credit price below cost: the difference goes to 5000. ──
const r2 = (await ret([{ product_id: 'p1', quantity: 3, unit_price: 4 }])).rows[0].r;
check('return 2: credit 12, cost 15', near(r2.credit, 12) && near(r2.cost, 15), r2);
const je2 = await one(`SELECT id FROM journal_entries WHERE reference_id = 'PORET-' || $1`, [r2.return_id]);
const lines2 = (await q(`SELECT a.account_code, l.debit, l.credit FROM journal_entry_lines l
                          JOIN chart_of_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.account_code`, [je2.id])).rows;
check('return 2: Dr 2000 12 / Cr 1300 15 / Dr 5000 3',
    lines2.length === 3
    && lines2[0].account_code === '1300' && near(lines2[0].credit, 15)
    && lines2[1].account_code === '2000' && near(lines2[1].debit, 12)
    && lines2[2].account_code === '5000' && near(lines2[2].debit, 3), lines2);
p = await po();
check('return 2: returned_amount 22', near(p.returned_amount, 22), p);
check('return 2: stock 9', (await stockOf('p1')) === 9);
await checkBalanced('after return 2');

// ── 3. Paying the rest flips the status to Paid through the return math. ──
await q(`UPDATE purchase_orders SET amount_paid = 28, payment_status = 'Partial' WHERE id = $1`, [PO]);
const r3 = await retErr([{ product_id: 'p1', quantity: 1 }]);
check('credit above what is owed is refused (50 - 22 - 28 = 0 left)', /still owed on this bill/.test(r3), r3);

// A second PO shows the Paid flip from the return itself.
const PO2 = (await one(`INSERT INTO purchase_orders (supplier_id, order_date, status, total_amount, amount_paid, payment_status)
                        VALUES ($1, '2026-03-01', 'Received', 20, 10, 'Partial') RETURNING id`, [SUP])).id;
await q(`INSERT INTO purchase_order_items (purchase_order_id, product_id, quantity, unit_price) VALUES ($1, 'p1', 4, 5)`, [PO2]);
await seedLayers('p1', 4, 5, '2026-03-01', 'PO-' + PO2);
await q(`UPDATE warehouse_stock SET quantity = quantity + 4 WHERE warehouse_id::TEXT = $1 AND product_id = 'p1'`, [W]);
await q(`SELECT return_to_supplier($1, '[{"product_id":"p1","quantity":2}]'::jsonb, $2, '2026-12-01', NULL, 'tester')`, [PO2, W]);
const p2 = await one(`SELECT returned_amount, payment_status FROM purchase_orders WHERE id = $1`, [PO2]);
check('return on a part-paid bill: 20 - 10 returned = 10 = paid -> Paid', near(p2.returned_amount, 10) && p2.payment_status === 'Paid', p2);
await checkBalanced('after the part-paid return');

// ── 4. Refusals change nothing. ──
const before = await snapshot();
check('more than delivered minus earlier returns is refused (5 of 10 left)',
    /delivered 10 and 5 already went back/.test(await retErr([{ product_id: 'p1', quantity: 6 }])));
check('a product not on the order is refused', /not on this purchase order/.test(await retErr([{ product_id: 'p2', quantity: 1 }])));
check('an unknown product is refused', /no longer exists/.test(await retErr([{ product_id: 'nope', quantity: 1 }])));
check('zero quantity is refused', /whole numbers/.test(await retErr([{ product_id: 'p1', quantity: 0 }])));
check('fractional quantity is refused', /whole numbers/.test(await retErr([{ product_id: 'p1', quantity: 1.5 }])));
check('negative price is refused', /cannot be negative/.test(await retErr([{ product_id: 'p1', quantity: 1, unit_price: -2 }])));
check('duplicate product lines are refused', /more than one line/.test(await retErr([{ product_id: 'p1', quantity: 1 }, { product_id: 'p1', quantity: 1 }])));
check('no lines is refused', /at least one product/.test(await retErr([])));
await q(`UPDATE products SET stock = 1 WHERE id = 'p1'`);
check('more than in stock is refused', /only 1 in stock/.test(await retErr([{ product_id: 'p1', quantity: 2 }])));
await q(`UPDATE products SET stock = 11 WHERE id = 'p1'`);
const DRAFT_PO = (await one(`INSERT INTO purchase_orders (supplier_id, order_date, status, total_amount)
                             VALUES ($1, '2026-03-01', 'Sent', 10) RETURNING id`, [SUP])).id;
check('an unreceived order is refused', /Only a received purchase order/.test(await retErr([{ product_id: 'p1', quantity: 1 }], { po: DRAFT_PO })));
check('refusals changed nothing', (await snapshot()) === before);

// ── 5. Callable with p_session NULL while enforcement is off. ──
await q(`UPDATE purchase_orders SET amount_paid = 5 WHERE id = $1`, [PO2]); // leave $5 owed
check('guarded signature accepts a NULL session', !(await errOf(
    `SELECT return_to_supplier($1, '[{"product_id":"p1","quantity":1}]'::jsonb, NULL, '2026-12-02', NULL, NULL, NULL)`, [PO2])));

done();
