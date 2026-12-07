"use client";

import { PricingCard } from "@/components/PricingCard";
import { createCheckout } from "@/lib";
import { cn } from "@/lib/utils";

export default function CheckoutPage() {
  async function handleCheckout() {
    await fetch("/api/checkout", { method: "POST" });
    await createCheckout("user_1", 2900);
  }

  return (
    <main className={cn("checkout-page")}>
      <PricingCard title="Pro Plan" amountCents={2900} highlighted />
      <button type="button" onClick={handleCheckout}>
        Start checkout
      </button>
    </main>
  );
}
