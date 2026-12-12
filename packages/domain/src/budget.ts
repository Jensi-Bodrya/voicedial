export interface BudgetState {
  maxAmount: number;
  reservedAmount: number;
  spentAmount: number;
}

export function canReserve(budget: BudgetState, amount: number): boolean {
  return budget.reservedAmount + budget.spentAmount + amount <= budget.maxAmount + 1e-9;
}

export function reserve(budget: BudgetState, amount: number): BudgetState {
  if (!canReserve(budget, amount)) throw new Error('budget_exhausted');
  return { ...budget, reservedAmount: budget.reservedAmount + amount };
}

export function settle(budget: BudgetState, reserved: number, actual: number): BudgetState {
  return {
    maxAmount: budget.maxAmount,
    reservedAmount: Math.max(0, budget.reservedAmount - reserved),
    spentAmount: budget.spentAmount + actual,
  };
}

export function release(budget: BudgetState, reserved: number): BudgetState {
  return { ...budget, reservedAmount: Math.max(0, budget.reservedAmount - reserved) };
}
