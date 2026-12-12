# Backup, restore, and deletion

Pilot retention is short and set in the customer agreement (`organisation.retention_policy_json`).

Deletion must cover:

1. Relational rows for the organisation (calls, turns, contacts, campaigns)
2. Object storage prefixes `org/{organisationId}/`
3. Export objects
4. Opik traces if content export was enabled (default is off)
5. Provider-side recording copies (raise a ticket; do not assume auto-delete)

Restore: PITR on managed PostgreSQL, then rehydrate object prefixes from the evidence bucket versioning.

Never restore a suppressed number into an active campaign list without a new consent artifact.
