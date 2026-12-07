import { stepA } from "./cycle-a";

export function stepB(depth: number): number {
  if (depth <= 0) return 0;
  return stepA(depth - 1) + 1;
}
