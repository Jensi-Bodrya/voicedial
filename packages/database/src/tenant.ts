export class TenantContext {
  constructor(
    public readonly organisationId: string,
    public readonly userId: string,
    public readonly role: string,
  ) {}
}

export function requireOrg<T extends { organisationId: string }>(row: T | undefined, orgId: string): T {
  if (!row || row.organisationId !== orgId) {
    const err = new Error('not_found');
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }
  return row;
}
