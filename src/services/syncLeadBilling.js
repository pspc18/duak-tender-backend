async function syncLeadBilling(connection, leadId) {
  const [[paymentRow]] = await connection.query('SELECT COALESCE(SUM(amount),0) total FROM lead_payments WHERE lead_id=?', [leadId]);
  let remaining = Number(paymentRow.total || 0);
  const [invoices] = await connection.query("SELECT id,grand_total FROM invoices WHERE buyer_type='client' AND COALESCE(lead_id,buyer_id)=? AND status='issued' ORDER BY invoice_date,id FOR UPDATE", [leadId]);
  for (const invoice of invoices) {
    const total = Number(invoice.grand_total || 0);
    const paid = Math.min(total, Math.max(0, remaining));
    const balance = Math.max(0, total - paid);
    const status = paid <= 0 ? 'unpaid' : balance > 0 ? 'partially_paid' : 'paid';
    await connection.query('UPDATE invoices SET paid_amount=?,balance_amount=?,payment_status=?,updated_at=NOW() WHERE id=?', [paid, balance, status, invoice.id]);
    remaining = Math.max(0, remaining - paid);
  }
  return Number(paymentRow.total || 0);
}

module.exports = syncLeadBilling;
