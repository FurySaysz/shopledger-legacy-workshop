const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function billedOrder(items, coupon = '') {
  return {
    id: 101,
    date: '17/11/2021',
    customer: 'Walk-in',
    status: 'completed',
    items,
    coupon,
    ...pricing.computeTotals(items, coupon)
  };
}

const rice = { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 1000, qty: 1 };
const ghee = { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 500, qty: 2 };
const unclassified = { id: 3, name: 'Unclassified item', price: 100, qty: 1 };

test('invoice prints the billed total and discounted GST for a mixed-HSN order', () => {
  const { lines, cgst, sgst, ...order } = billedOrder([rice, ghee], 'SAVE10');
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(
    [printed.discount, printed.tax, printed.cgst, printed.sgst, printed.total],
    [150, 157.25, 78.63, 78.62, 2007.25]
  );
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 46.25], [12, 111]]);
  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice and checkout agree for a full-price line using fallback GST', () => {
  const order = billedOrder([unclassified]);

  assert.equal(order.total, 118);
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 100, discount: 0, tax: 18, cgst: 9, sgst: 9, total: 118,
    rows: [{
      name: 'Unclassified item', sku: '-', hsn: '-', qty: 1,
      price: 100, gstPercent: 18, line: 100, lineTax: 18
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice uses the same GST slabs as checkout for mixed HSN lines', () => {
  const order = billedOrder([rice, ghee]);
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(order.lines.map(({ gstPercent, tax }) => [gstPercent, tax]), [[5, 50], [12, 120]]);
  assert.deepEqual([order.tax, order.cgst, order.sgst, order.total], [170, 85, 85, 2170]);
  assert.deepEqual(printed.rows.map(({ hsn, gstPercent, lineTax }) => [hsn, gstPercent, lineTax]), [
    ['1006', 5, 50], ['0405', 12, 120]
  ]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [170, 85, 85, 2170]);
});

test('checkout apportions the capped discount before calculating GST', () => {
  const order = billedOrder([rice, ghee], 'SAVE10');

  assert.deepEqual(order.lines.map(({ discount, taxable, tax }) => [discount, taxable, tax]), [
    [75, 925, 46.25], [75, 925, 111]
  ]);
  assert.deepEqual([order.discount, order.tax, order.cgst, order.sgst, order.total], [150, 157.25, 78.63, 78.62, 2007.25]);
});

test('invoice honors the stored discount even when the named coupon is ineligible today', () => {
  const belowMinimum = billedOrder([unclassified], 'FLAT50');
  const historical = { ...billedOrder([rice], 'DIWALI20'), discount: 200, tax: 40, total: 840 };

  assert.equal(invoice.computeInvoiceFigures(belowMinimum).discount, 0);
  const html = invoice.render(historical);
  assert.match(html, /Coupon Discount \(DIWALI20\)<\/td><td[^>]*>-₹200\.00/);
  assert.match(html, /<td class="r">5%<\/td><td class="r">₹40\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹840\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  const result = reports.getGstReconciliation({ orders: [historical] });
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.rows[0].invoiceDiscount, 0);
});

test('invoice and checkout interpret percentage, decimal, and zero GST overrides the same way', () => {
  const items = [12, 0.12, 0].map(gstRate => ({ ...unclassified, gstRate }));
  const order = billedOrder(items);
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(order.lines.map(line => line.tax), [12, 12, 0]);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [12, 12, 0]);
  assert.equal(order.total, 324);
  assert.equal(printed.total, 324);
});

test('invoice rounds GST at the line level like checkout', () => {
  const tinyLine = { ...unclassified, price: 0.02 };
  const order = billedOrder([tinyLine, tinyLine]);
  const printed = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 0);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0, 0]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0, 0, 0, 0.04]);
});

test('reconciliation agrees with checkout for a mixed-HSN sale and excludes cancelled orders', () => {
  const order = billedOrder([rice, ghee], 'SAVE10');
  const result = reports.getGstReconciliation({ orders: [order, { ...order, status: 'cancelled' }] });

  assert.deepEqual(result, {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 101, date: '17/11/2021', customer: 'Walk-in', coupon: 'SAVE10',
      ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 157.25, ledgerTotal: 2007.25,
      invoiceDiscount: 150, invoiceTax: 157.25, invoiceTotal: 2007.25, delta: 0, matched: true
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('historical invoices keep billed amounts when line GST cannot be reconstructed', () => {
  const order = { ...billedOrder([unclassified]), tax: 17, total: 117 };
  const html = invoice.render(order);

  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹17\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹117\.00/);
  assert.match(html, /<td class="r">—<\/td><td class="r">—<\/td>/);
  assert.match(html, /Line GST is unavailable because recalculated GST differs from billed GST/);
  const result = reports.getGstReconciliation({ orders: [order] });
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.rows[0].invoiceTax, 18);
  assert.equal(result.rows[0].delta, 1);
});
