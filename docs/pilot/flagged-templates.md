# HR / receptionist feature-flag smoke tests

Flags default to false.

- `FEATURE_HR_TEMPLATE`: template is visible, contacts labelled Candidates, no ranking/rejection UI.
- `FEATURE_INBOUND_RECEPTIONIST`: inbound number maps to a published receptionist version, FAQ-only answers, callback on unknown questions, no warm transfer.

Do not advertise either as generally available.
