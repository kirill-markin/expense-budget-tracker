# Publishing to the MCP Registry

This is the canonical operator guide for publishing the hosted Nentaf MCP
server to the official MCP Registry. The Registry manifest is the root
[`server.json`](../server.json). Publication is intentionally manual and
independent of the ordinary application deploy.

The server uses the DNS-owned Registry name `com.nentaf/nentaf` and the hosted
Streamable HTTP endpoint `https://mcp.nentaf.com/mcp`. The DNS namespace is
authenticated by an Ed25519 ownership proof at `nentaf.com`.

See the [published Registry record for `com.nentaf/nentaf` 1.8.0](https://registry.modelcontextprotocol.io/v0.1/servers/com.nentaf%2Fnentaf/versions/1.8.0).

Keep `https://mcp.expense-budget-tracker.com/mcp` available to clients using the
legacy Registry entry. Retain the legacy DNS proof and the `MCP_PRIVATE_KEY`
Actions secret. [Legacy Registry record for `com.expense-budget-tracker/expense-budget-tracker` 1.7.0](https://registry.modelcontextprotocol.io/v0.1/servers/com.expense-budget-tracker%2Fexpense-budget-tracker/versions/1.7.0)

The MCP Registry is preview software. Recheck the official
[authentication](https://modelcontextprotocol.io/registry/authentication),
[remote-server](https://modelcontextprotocol.io/registry/remote-servers), and
[versioning](https://modelcontextprotocol.io/registry/versioning) requirements
before credential setup or publication.

## What is published

`server.json` publishes metadata only. It points clients to the existing remote
server and does not package or deploy application code. The manifest includes:

- the domain-owned Registry name and shared product version;
- the public GitHub repository and stable repository identifier;
- the hosted Streamable HTTP MCP endpoint;
- first-party website, [MCP connector guide](https://nentaf.com/docs/mcp-connector/),
  API documentation, support, privacy, and terms links;
- SVG and PNG icons; and
- publisher metadata describing categories, authentication, and the five tools.

The publisher-provided metadata must remain below the Registry's 4,096-byte
limit. Keep detailed operational documentation in the linked pages instead of
expanding the manifest indefinitely.

## Pull-request validation

The required `PR Quality Gate` runs the shared version-alignment checker on
every pull request. When `server.json` or either Registry workflow changes, the
same required job also downloads the pinned 2025-12-11 schema and validates the
manifest. These checks do not use `NENTAF_MCP_PRIVATE_KEY` and cannot publish.

Do not create a separate version checker or Registry validation workflow. Keep
the shared version in `server.json` aligned by following
[`version-bump.md`](version-bump.md).

## Prerequisites

Complete credential setup and first publication only after this workflow and
manifest have been promoted to `main` and an operator has approved the external
writes.

The setup operator needs:

- repository-admin access through an authenticated GitHub CLI session;
- `curl`, `dig`, `gh`, `openssl`, `python3`, and `base64`;
- `scripts/cloudflare/.env` with `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_NENTAF_ZONE_ID` set to the Zone ID from the `nentaf.com` domain
  overview in Cloudflare; and
- a Cloudflare token that can read the `nentaf.com` zone and create DNS records
  there.

The setup script verifies that the current checkout resolves to
`kirill-markin/expense-budget-tracker` and that the configured Cloudflare zone
is exactly `nentaf.com` before it writes anything.

## One-time credential setup

From the repository root on `main`, run:

```sh
bash scripts/cloudflare/setup-mcp-registry-credential.sh
```

The script reads the existing gitignored Cloudflare credentials, inspects all
root TXT records and the GitHub secret list, and changes state only when both the
MCP ownership proof and `NENTAF_MCP_PRIVATE_KEY` are absent. It then:

1. generates one Ed25519 keypair in a restricted temporary directory;
2. adds one root TXT record in the form
   `v=MCPv1; k=ed25519; p=<PUBLIC_KEY>` without replacing unrelated TXT records;
3. re-reads Cloudflare state and stores the 64-character private key as the
   `NENTAF_MCP_PRIVATE_KEY` GitHub Actions secret;
4. verifies the exact proof through Cloudflare and Google public DNS resolvers;
   and
5. removes local key material without printing the private key.

When both the valid TXT proof and GitHub secret already exist, the script
verifies public DNS and exits without rotating the credential. It fails on a
malformed, duplicate, or one-sided state and prints the corresponding recovery
action.

## Manual publication

Before dispatching, confirm every URL in `server.json` is public and returns the
intended content or authentication response. In particular, verify the MCP
guide, API guide, support, privacy, terms, three icon URLs, and the hosted MCP
endpoint.

Confirm that the exact manifest version is still absent. Read the version from
`server.json`, require a valid SemVer string, and URL-encode it so the preflight
always targets the manifest being published. The `&&` prevents `curl` from
running when extraction or validation fails:

```sh
encoded_server_version="$(
python3 <<'PY'
import json
import re
from pathlib import Path
from urllib.parse import quote

semver_pattern = re.compile(
    r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)
manifest = json.loads(Path("server.json").read_text(encoding="utf-8"))
if not isinstance(manifest, dict):
    raise TypeError("server.json must contain a JSON object")
version = manifest.get("version")
if not isinstance(version, str) or semver_pattern.fullmatch(version) is None:
    raise ValueError("server.json version must be a valid SemVer string")
print(quote(version, safe=""))
PY
)" && curl -i \
  "https://registry.modelcontextprotocol.io/v0.1/servers/com.nentaf%2Fnentaf/versions/${encoded_server_version}"
```

HTTP 404 is the publishable state. HTTP 200 means the immutable version already
exists and must not be republished with changed metadata.

Dispatch the workflow explicitly from `main`:

```sh
gh workflow run mcp-registry-publish.yml \
  --repo kirill-markin/expense-budget-tracker \
  --ref main
```

The workflow rejects every non-`main` ref. Its first executable step records a
conservative deadline 840 seconds later: the 900-second job limit minus a
60-second platform safety buffer. The publication job pins checkout and Node
setup actions to reviewed commit SHAs. Before reading the private key, it
downloads the 2025-12-11 schema and verifies SHA-256
`3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0`, installs
the exact integrity-locked dependencies with lifecycle scripts disabled, runs
the repository-local `ajv-cli@5.0.0`, records the validated `server.json`
SHA-256, runs the shared version checker, and confirms that the exact
name/version returns 404. The controlled pre-publication processes have
explicit execution deadlines: 75 seconds for the schema download, 15 seconds
for its checksum verification, 90 seconds for locked dependency installation
and AJV validation, 15 seconds for the manifest digest, 30 seconds for version
alignment, 75 seconds for the publisher download, 15 seconds for its checksum
verification, 30 seconds for extraction, and 60 seconds for DNS authentication.
Each deadline allows a further five seconds for forced termination. The
workflow downloads the official Linux ARM64 archive from the
[release pinned in the publication workflow](../.github/workflows/mcp-registry-publish.yml)
and verifies its independently pinned SHA-256 digest before extraction or
execution. A publisher upgrade requires a reviewed tag and independently
verified digest. The workflow exposes `NENTAF_MCP_PRIVATE_KEY` only to the
verified publisher's DNS login step.

The publish command has a five-minute execution deadline. The workflow sends
`TERM` at the deadline and `KILL` ten seconds later if the process has not
stopped. Before publication, the workflow requires at least 540 seconds before
the conservative deadline: 300 seconds for the publisher, 10 seconds for
forced termination, 170 seconds for reconciliation (six 20-second requests and
five 10-second retry delays), and a 60-second transition/reporting buffer. It
then reverifies the validated `server.json` SHA-256 under a 15-second deadline
immediately before marking publication attempted and invoking the publisher.
Insufficient budget or digest drift fails before publication starts. The
separate 60-second platform safety buffer leaves 120 seconds beyond the
480-second publisher-and-reconciliation maximum.

The publisher's exit status, including a timeout status, is not treated as the
final outcome because a network failure or timeout can happen after the
Registry accepts the immutable record. Once publication starts, the workflow
records that status and runs the exact-version reconciliation step even if the
publisher step reports failure. It succeeds only when an HTTP 200 response
contains a nested `.server` record that semantically equals the complete
reviewed `server.json`. Object key order is irrelevant; array order and
cardinality are exact. Registry-owned top-level `_meta` is outside the
comparison, while publisher-provided `.server._meta` must match. A matching
record reconciles a non-zero or timed-out publisher exit; a missing or
mismatched record fails with the publisher status and Registry response
context. The resulting GitHub job summary is secret-free.

## Successful verification

Read the exact published record:

```sh
server_version="$(jq -r '.version' server.json)"
curl -fsS \
  "https://registry.modelcontextprotocol.io/v0.1/servers/com.nentaf%2Fnentaf/versions/${server_version}"
```

Also check the Registry's latest search result:

```sh
curl -fsS \
  'https://registry.modelcontextprotocol.io/v0.1/servers?search=com.nentaf%2Fnentaf&version=latest'
```

Confirm the returned name, version, remote URL, repository identity, website,
documentation, support, privacy, terms, and icon URLs. A successful workflow
summary records the published commit, verified publisher version and digest,
publisher exit status, exact verification endpoint, and reconciliation outcome
without including credentials. HTTP 200 alone is insufficient: the response's
nested `.server` record must semantically equal the complete reviewed
`server.json`.

## Immutable-version behavior

Registry name/version pairs are immutable. The manual workflow treats:

- HTTP 404 from the exact version endpoint as permission to continue; and
- HTTP 200 during preflight as a hard duplicate error requiring a later shared
  product version; and
- the post-publish CLI exit as provisional until the exact matching Registry
  record is present or reconciliation retries are exhausted.

Do not edit and retry an already published version. Do not switch back to the
abandoned `io.github.kirill-markin/expense-budget-tracker` identity.

## Publication after a version bump

Use this order for every later release:

1. Confirm every product, runtime, lockfile, and `server.json` version is
   already identical per [`version-bump.md`](version-bump.md).
2. Merge and promote the release to `main` through the normal reviewed flow.
3. Confirm the deployed remote and every public manifest URL are healthy.
4. Confirm the new exact Registry name/version returns 404.
5. Dispatch `mcp-registry-publish.yml` from `main`.
6. Verify the exact record and latest search response.

Application deployment does not publish Registry metadata automatically.

## Credential recovery and rotation

These steps apply to the `nentaf.com` proof and its dedicated Actions secret.
The GitHub secret value cannot be read back. The setup script requires a
complete credential pair before reusing an existing proof.

- TXT proof present, secret missing: restore the original matching private key
  as `NENTAF_MCP_PRIVATE_KEY`. If it is unavailable, remove only that MCP
  ownership TXT record, verify its public disappearance, and rerun the setup
  script.
- Secret present, TXT proof missing: restore the matching public proof if the
  private key is recoverable. Otherwise delete `NENTAF_MCP_PRIVATE_KEY` and
  rerun after confirming that no MCP ownership TXT record remains.
- Multiple or malformed MCP proofs: determine which key is intended, then
  remove only the duplicate or malformed records beginning with `v=MCPv1;`.
  Preserve SPF, DKIM, site-verification, and every other unrelated TXT record.
- Ambiguous GitHub secret update: inspect whether `NENTAF_MCP_PRIVATE_KEY`
  exists. For a clean rotation, delete both the secret and only its matching
  MCP ownership TXT proof before rerunning.

Credential deletion and DNS changes are deliberate operator actions. Perform
them only with explicit approval and never as part of ordinary deployment or
pull-request validation.
