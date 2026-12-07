import { createBillingPortalAction } from "@/app/actions/billing";
import { PricingCard } from "@/components/PricingCard";
import { cn } from "@/lib/utils";

export default async function DashboardPage() {
  const result = await createBillingPortalAction("user_1", "user@example.com");
  const lazyMod = await import("@/lib/analytics");
  lazyMod.trackEvent("dashboard_viewed", "user_1");

  return (
    <main className={cn("dashboard-page")}>
      <PricingCard title="Team Plan" amountCents={9900} />
      <pre>{JSON.stringify(result)}</pre>
    </main>
  );
}
