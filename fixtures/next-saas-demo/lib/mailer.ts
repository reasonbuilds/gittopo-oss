import { cn } from "@/lib/utils";
import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_API_KEY);

export async function sendReceipt(to: string, subject: string): Promise<string> {
  await resend.emails.send({
    from: "billing@example.com",
    to,
    subject,
    text: cn("Receipt:", subject),
  });
  return to;
}
