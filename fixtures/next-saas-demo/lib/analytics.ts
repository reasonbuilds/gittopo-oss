import { cn } from "@/lib/utils";
import { PostHog } from "posthog-node";

const client = new PostHog(process.env.POSTHOG_KEY ?? "");

export function trackEvent(event: string, distinctId: string): string {
  client.capture({ distinctId, event });
  return cn("tracked", event);
}
