import { invoices } from "@/db/schema";
import { prisma } from "@/lib/prisma";
import { formatCurrency } from "@/lib/utils";
import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_API_KEY ?? "");

export async function createCheckout(userId: string, amountCents: number) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  const sub = await prisma.subscription.create({
    data: {
      plan: "pro",
      userId: user?.id ?? userId,
    },
  });
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    metadata: {
      subscriptionId: sub.id,
      invoiceTable: String(invoices),
      displayAmount: formatCurrency(amountCents),
    },
  });
  return session;
}
