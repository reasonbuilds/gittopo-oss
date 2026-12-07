"use server";

import { createCheckout } from "@/lib";
import { sendReceipt } from "@/lib/mailer";
import { cn } from "@/lib/utils";

export async function createBillingPortalAction(userId: string, email: string) {
  const session = await createCheckout(userId, 2900);
  await sendReceipt(email, cn("Billing", "portal"));
  return session;
}
