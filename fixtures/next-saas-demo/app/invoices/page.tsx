import { getInvoiceSummary } from "@/lib";
import { formatCurrency } from "@/lib/utils";

export default async function InvoicesPage() {
  const summary = await getInvoiceSummary(4900);
  return (
    <main>
      <h1>Invoices</h1>
      <p>{formatCurrency(4900)}</p>
      <p>{summary}</p>
    </main>
  );
}
