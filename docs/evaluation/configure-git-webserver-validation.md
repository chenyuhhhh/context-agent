# configure-git-webserver repair validation

## Outcome

- Reward: **0**
- Infrastructure failures: 0
- Cost: $0.944294
- Model calls: 35
- Agent execution: 9m14s

## What the repair validated

1. **Read-only Execution routing:** no pure read-only Execution assignment was accepted. All three Execution requests expected persistent mutation. The first configured the service; the second/third reset repository/publication state. The second terminated due to a provider fetch failure and was retried.
2. **External path policy:** no Guarded denial occurred. Execution inspected and modified `/git/server`, `/var/www/git-publish`, and nginx state. The prior path-policy inconsistency is fixed.
3. **Change measurement:** external changes were measured, including `/git/server/`, repository refs/objects/HEAD, and `/var/www/git-publish/current`.

## Remaining failure

The external verifier's SSH clone did not create `server-test`; subsequent Git commands reported “not a git repository” and HTTP remained 404. The agent installed Git/nginx/curl and created `user`, but did not install/start `openssh-server`, interpreting “I'll setup login” as excluding the SSH transport service. The reference environment expects SSH service availability while only authentication setup is left to the user.

The final repository was intentionally restored to an empty first-use state, which is correct for the requested clone/create/commit/push sequence. The failure was transport readiness, not the empty repository itself.

## Measurement follow-up

Although changed-file measurement worked, validation claims still appeared unavailable because the delegated model used `kind: run` for observed shell commands and file evidence outside `/app`. After this trial the verifier was extended to associate tool/run evidence with exact observed command/path arguments and to permit non-sensitive external file evidence in `external-isolated` mode.
