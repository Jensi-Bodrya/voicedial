const creditFormatter = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });

export function formatCredits(credits: number) {
  return creditFormatter.format(credits);
}
