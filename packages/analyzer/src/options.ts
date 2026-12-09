export function parseWholeNumber(value: string, option: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(`${option} must be a non-negative whole number`);
  }
  return number;
}
