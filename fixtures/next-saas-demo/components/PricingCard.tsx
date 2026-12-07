"use client";

import { cn, formatCurrency } from "@/lib/utils";

export interface PricingCardProps {
  title: string;
  amountCents: number;
  highlighted?: boolean;
}

export function PricingCard({ title, amountCents, highlighted }: PricingCardProps) {
  return (
    <section className={cn("card", highlighted && "card-highlighted")}>
      <h2>{title}</h2>
      <p>{formatCurrency(amountCents)}</p>
    </section>
  );
}
