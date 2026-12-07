import { stepB } from "./cycle-b";

export function stepA(depth: number): number {
  if (depth <= 0) return 0;
  return stepB(depth - 1) + 1;
}
