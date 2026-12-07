import { createCheckout } from "@/lib";
import { trackEvent } from "@/lib/analytics";
import { formatCurrency } from "@/lib/utils";

export async function GET() {
  const appUrl = process.env.APP_URL ?? "http://localhost:3000";
  return Response.json({ ok: true, appUrl, defaultPrice: formatCurrency(2900) });
}

export async function POST(request: Request) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? "";
  const body = (await request.json()) as { userId?: string; amountCents?: number };
  const session = await createCheckout(body.userId ?? "anon", body.amountCents ?? 2900);
  trackEvent("checkout_started", body.userId ?? "anon");
  return Response.json({ session, configured: webhookSecret.length > 0 });
}
