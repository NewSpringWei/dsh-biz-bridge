# Biz Bridge Service (dsh-biz-bridge)

Expose DeepSeek Harness (DSH) agent capabilities to business systems over standard HTTP: a signed request returns either a streaming (SSE) response or an asynchronous callback; reusing `session_id` continues the conversation, and task scheduling plus logs live in SQLite. The plugin also relays attachments in both directions (business systems submit images/files by URI; registered agent artifacts are returned through signed download endpoints) and provides the capability platform (register capabilities, publish browser SDK artifacts and prompt templates, admin console).

## One package, two roles

| Role | Entry | Installed in | Does |
| --- | --- | --- | --- |
| GUI panel | `.` (`lib/panel.mjs`) | the GUI profile (desktop / web) | shows service status, start/stop, logs; creates no directory, opens no database, starts no process |
| Service runtime | `./runtime` (`lib/index.mjs`) | a dedicated `bizbridge` profile | serves HTTP/SSE/callbacks, the capability platform and the admin console |

The panel starts the service detached: **quitting the GUI does not stop it**. The panel only monitors and controls; it never reads or writes the business database.

## Install and start

```bash
# 1. install the runtime into a dedicated profile (its @deepseek-ai/dsh-base dependency is bootstrapped)
dsh plugin --profile bizbridge add ./release/dsh-biz-bridge-0.2.0.tgz

# 2. start the service
dsh --profile bizbridge
```

Log lines `activation rescue` and `activated` mean success. Install the same tgz into the GUI profile to get the panel.

## Panel and admin console

- **Panel**: "Biz Bridge Service" on the GUI Plugins page; mountable in the left sidebar, Settings → Navigation, or Settings → Built-in plugins. Four read-only cards plus service start/stop and log viewing.
- **Admin console**: `http://127.0.0.1:42731/bizbridge/admin` (password in the profile config, default `bridge-admin`). Manage capabilities, SDK artifacts, prompt templates, client assignment, usage and audit.

## Data root

`<DSH_HOME>/dsh-biz-bridge-home/runtime` — follows `DSH_HOME`, independent of the process cwd; after changing the home or moving the whole directory, instance records and artifacts still line up. The bridge is a separate process, single instance per home.

## Security boundary

Built for **trusted business systems** that hold a private key and authenticate by signature; content forwarded by a business system may originate further upstream and is still treated as untrusted at the content layer. The plugin owns ingress validation (signature, SSRF, path traversal, authorization, attachment size and integrity) and agent tool constraints; the DSH runtime provides the read boundary and container isolation. With no client configured the service still starts, but every API returns 401 (fail-closed).

## Documentation

- [Build, test and release](building.md)
- [Configuration and deployment](config.md)
- [HTTP access: signing protocol, endpoints, error codes](api.md)
- [Security model](security.md)
- Changelog: [release/CHANGELOG.md](https://github.com/NewSpringWei/dsh-biz-bridge/blob/main/release/CHANGELOG.md)
