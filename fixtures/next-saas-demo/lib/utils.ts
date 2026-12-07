export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function formatCurrency(amountCents: number): string {
  return `$${(amountCents / 100).toFixed(2)}`;
}
