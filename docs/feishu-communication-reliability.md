# Feishu communication: credential ownership and recovery

## Priority and limits

Communication must not depend on an assignment completing or on the model noticing an error. Keep the existing persistent Outbox and history cursors; do not introduce a second event consumer for diagnosis. An authenticated bot API call, a ready consumer, and a real incoming request with an observed reply are separate acceptance checks.

No implementation can promise that a network, host, or upstream platform will never fail. When Feishu itself is unavailable, it cannot reliably deliver its own outage alert: the local health panel and an independently invoked health check must remain available.

## Credential storage

Use a dedicated machine-local runtime directory outside the source checkout, for example the deployment's existing private CLI configuration directory. Never store real credentials under `src`, `lib`, Git, a rollout file, settings, or a Session.

The plugin-managed directory contains:

- `app-secret`: the secret, with owner-only permissions (Windows directory ACL restricted before import).
- `superagent-bot.json`: non-secret app ID and brand identifying the account this directory owns.
- `config.json`: generated CLI configuration with `strictMode: bot`, one app, no user identities, and `appSecret: {source: file, id: <absolute-secret-path>}`.

The native CLI file source avoids making bot communication depend on a Windows registry keychain blob. Retain a secure offline backup; a missing secret cannot be invented or recovered from a token.

Import or rotate through stdin, never through argv or a chat message (Node 24+):

```text
node scripts/set-feishu-secret.mjs <absolute-config-dir> <app-id> [feishu|lark]
```

The script rejects credential directories inside the source checkout. On Windows it restricts directory inheritance and grants the current account, SYSTEM and Administrators before writing. It prints status and app identity only, not the secret. Do not automatically import another plugin's secrets at runtime.

## Repair and recovery

Only directories with the explicit identity manifest are managed. Existing unrelated CLI configurations are not silently adopted.

At initial account resolution and each bot command/event-consumer spawn, a managed directory is checked. Missing/corrupt configuration or a config reverted to keychain is restored from the identity manifest to the file source and strict bot-only mode. Missing/unreadable secret or malformed identity fails closed, rather than guessing an account or broadening authorization.

When initial account authentication fails, one gate retries the missing account at most once per 60 seconds. Recovery probes are single-flight. Source disable/abort cancels them. Success updates the existing deployment in place and starts all Feishu loops together: messages, card actions, bot menu, history recovery and chat labels. Workers are not restarted merely to recover a source account.

Existing live-consumer retry remains exponential, capped at 60 seconds. Existing persistent Outbox and history backfill remain responsible for delivery retries and messages missed during downtime. Neither account recovery nor local diagnosis should bypass CLI single-bus checks.

## Health inspection

```text
node scripts/check-feishu.mjs <absolute-cli> <absolute-config-dir> [state-dir]
```

The check never starts another event consumer or rewrites configuration. It reports managed credentials, bot-only mode, a real bot API result, existing event bus/message consumer, pending Outbox count and the existence of profile boot configuration. It does not print messages, auth tokens or arbitrary CLI diagnostics. A nonzero exit must be investigated, not masked; pending count alone is not a failure because a legitimate in-flight reply may exist.

## Deployment acceptance

1. Test credentials without changing owner/allowlist policies or enabling a user identity.
2. Confirm main profile boot configuration exists and is backed up. Do not restart a healthy in-memory host when its on-disk profile is missing, and do not overwrite recent settings with a stale backup without review.
3. Run credential/recovery/environment/message/Outbox regressions, TypeScript validation, and build.
4. Deploy and reload through the existing DSH installation; an isolated verification build does not update the running plugin.
5. Confirm one bus and expected consumers, initial setup problem cleared, ready live/history health, and no stuck Outbox replies.
6. Observe a real authorized operator message and its reply in the original conversation. A synthetic bot message or API-only check is not this end-to-end acceptance.
7. Test startup failure then recovery in automated tests; exercise a host restart only after preserving configuration and ongoing work.

The 2026-11-28 incident established that the original platform secret still worked. It did not establish why the CLI's prior credential state became unusable. Do not infer a user reset or DPAPI corruption solely from 20140 or a direct DPAPI call with unknown entropy.
