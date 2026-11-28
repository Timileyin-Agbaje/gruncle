import { db } from "./db";

export async function saveInvoice(invoice: { id: string; total: number }) {
  db.insert("invoices", invoice);
  return { saved: true, id: invoice.id };
}

export async function loadInvoice(id: string) {
  const row = db.get("invoices", id);
  return { id, total: row.total };
}
