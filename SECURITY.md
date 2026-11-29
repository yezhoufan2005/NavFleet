# Security Policy

NavFleet is a read-only fleet monitoring platform intended for a single-instance, internal network deployment.

## Supported scope

Security fixes should be reported for the currently maintained branch and the latest published release. The supported deployment components include:

- the Node.js backend and REST / WebSocket authentication;
- the Vue console and its same-origin proxy path;
- Docker Compose, Nginx, Mosquitto and MongoDB deployment wiring;
- configuration writes, RBAC, sessions, audit records and notification configuration.

The product does not send control commands to vehicles. MQTT telemetry is an input channel; configuration writes are limited to the operator configuration domain.

## Reporting a vulnerability

Please do not open a public issue for an unfixed vulnerability. Use the repository's private security reporting mechanism on GitHub, or contact the repository maintainers through a private channel available to the project team.

Include:

- the affected component and version or commit;
- the smallest reproducible description;
- the impact and required permissions or deployment conditions;
- any logs or test data needed to confirm the report, with secrets removed.

Do not include passwords, tokens, private keys, personal data or production URLs in a report. If a secret was exposed, revoke or rotate it immediately and mention only the variable or credential type in the report.

The maintainers will acknowledge a report when they can, validate the impact, coordinate a fix and publish details after a fix or mitigation is available. The project may keep technical exploitation details private when disclosure would put deployed fleets at risk.

## Deployment baseline

Deployments should follow [the deployment guide](deploy/docs/deployment.md) and the environment reference in [config-reference.md](deploy/docs/config-reference.md).

- Use a non-default `JWT_SECRET`, administrator password and MongoDB credentials in production.
- Keep `COOKIE_SECURE=true` for HTTPS deployments.
- Keep Mosquitto anonymous access disabled and use separate subscriber and publisher credentials.
- Keep `DEBUG_INGEST_ENABLED=false` in production.
- Restrict the management interface and monitoring endpoints to the internal network.
- Do not expose MongoDB or the MQTT broker directly to an untrusted network.
- Treat `config-runtime/` as operational data and back it up according to the deployment procedure.
