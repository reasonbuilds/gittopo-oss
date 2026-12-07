import { invoices } from "@/db/schema";
import { formatCurrency } from "@/lib/utils";
import OpenAI from "openai";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

export async function getInvoiceSummary(amountCents: number): Promise<string> {
  const response = await openai.responses.create({
    model: "gpt-4.1-mini",
    input: `Summarize invoice ${String(invoices)} for ${formatCurrency(amountCents)}`,
  });
  return String(response);
}
