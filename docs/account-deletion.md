# Hosted account deletion

In the hosted app, **Settings > Delete account** requires a verified Cognito
sign-in from the preceding ten minutes and confirmation with the signed-in
account's email. The request works without an active workspace. After the
database commit, the response clears the session, refresh, sign-in indicator,
CSRF, and workspace cookies. The browser then opens the **Account deletion
requested** receipt. The control is available only in hosted accounts outside
Demo.

## Live data and access

- Postgres uses the verified Cognito subject. It removes the account mirror,
  settings, memberships, activity days, chat rate events, and existing OTP
  challenges and send records for the mirrored email. Separate sign-in
  attempts can generate new OTP records.
- Sole-member workspaces are removed through the existing workspace deletion
  function. This includes ledger entries, account metadata, workspace settings,
  budgets, archived budget rows, and public monthly shares. The entire request
  rolls back if a sole-member workspace contains a private chat, attributed
  share, or LLM telemetry belonging to another account. This includes
  standalone transcription spans without a chat session. Settings then
  directs the user to support.
- Shared workspaces keep their financial records, workspace settings, and other
  members' access. A public monthly share keeps its settings, category
  selections, and existing public link. If the departing account created it,
  the purge clears the creator attribution. Search engines and clients can
  retain copies of previously public content.
- API keys, OAuth connections, and their authorization codes and tokens are
  removed in the same commit. Client registrations are independent of user
  identity and remain. The subject marker prevents older signed browser tokens
  from reaching the app or admin and prevents account reprovisioning. Database
  locks serialize in-flight writes against the purge.
- The departing user's private chat sessions, items, file metadata,
  cancellations, and LLM telemetry are removed from Postgres, including in
  shared workspaces. If a later telemetry batch includes spans from the
  deleted subject, the insert skips those spans and continues processing
  other users' spans. See the
  [account deletion migration](../db/migrations/0093_account_deletion.sql).

## External cleanup

The hosted web worker first disables and deletes the Cognito identity by its
stable subject. Disabling the identity invalidates its refresh credentials.
After identity cleanup, a later sign-up with the same email starts with a new
subject and new data.

The worker sweeps each recorded chat session's S3 prefix after the 30-minute
upload grace period, including objects without a file metadata row. Previously
issued short-lived S3 URLs can continue to work until they expire or the
object is removed. The bucket lifecycle covers objects outside the sweep,
such as uploads from already-removed sessions and writes arriving after the
sweep.

A failed or interrupted cleanup task can be retried after its five-minute
lease expires. Each completed task clears the subject or session ID it used
from the queue. Operators can check the queue for pending work and the
existing web error alarm for cleanup failures.

## Retained copies

| Location | Coverage |
| --- | --- |
| RDS automated recovery | Seven days of point-in-time recovery. |
| AWS Backup recovery points | Daily RDS snapshots retain their original contents until they expire after 35 days. Manual snapshots or copies, if taken, have their own lifecycle. |
| Chat S3 bucket | The deployed bucket is unversioned. Session objects qualify for asynchronous expiry after 90 days. Incomplete multipart uploads qualify for abort after one day. The AWS Backup plan selects RDS. |
| Deletion marker | The SHA-256 Cognito subject digest and cleanup timestamps remain for 36 days after completion. A pending job retains the identifiers it still needs. |
| Service and audit logs | Hosted ECS CloudWatch logs have 30-day retention, ALB access logs expire after 90 days, and relevant Lambda groups have no configured expiry. Existing logs and AWS audit events follow their service settings. Cleanup task errors record the failed stage, lease ID, and error type. |
| AI processors and client copies | Built-in chat stores transcripts in Postgres and requests `store: false` from OpenAI Responses. Provider-side copies follow the provider and project settings. External AI clients control their own copies. |

Read-only production configuration confirmed the RDS recovery, AWS Backup,
and chat bucket settings. Keep a restored database offline until you can
account for every deletion from the selected restore point through cutover.
Use deletion markers and any other authoritative deletion evidence to compare
restored subject digests and rerun the purge in isolation for matches. Keep
the restore offline if expired markers, a backup gap, or deletions after the
latest marker copy leave any of that interval unaccounted for. Confirm that
deleted accounts, their purged data, and their old credentials are
inaccessible before cutover.

## Deployment and verification

An isolated test with synthetic accounts in a disposable Postgres database,
Cognito pool, and S3 bucket exercised request acceptance, access revocation,
and cleanup retries. A successful request returns HTTP 202 after the live
database purge commits and queues external cleanup.

Keep the website publication gate in place until read-only production checks
confirm the reviewed build, applied migration, and hosted feature
availability. Use isolated synthetic accounts to verify access revocation,
data purge, preservation of shared records and public links, and completion
of Cognito and S3 cleanup. Any production deletion test requires separate
authorization. Confirm that both Privacy and Terms accurately describe the
verified process and retention coverage for every locale considered for
publication. See the
[submission checklist](openai-mcp-submission.md#security-and-privacy-audit).
