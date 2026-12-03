# LanifShell

Free, open-source SSH client, SFTP browser, SSH tunnel manager, multi-engine database GUI and encrypted secrets vault in one cross-platform desktop app — a MobaXterm, PuTTY and Termius alternative for Windows, macOS and Linux.

## Features

- **SSH client** — tabbed terminal (xterm.js) with WebGL rendering, profiles, jump hosts, agent forwarding, port forwarding, runbooks and command-risk approval gates.
- **SFTP browser** — file transfer with drift detection, mounts and remote text editing.
- **Tunnels & networking** — local/remote/dynamic tunnels, SOCKS5 proxy, bundled `netd` sidecar and a WireGuard/Wintun-based VPN engine.
- **Database GUI** — PostgreSQL, MySQL, MongoDB, Redis, ClickHouse, SQL Server and HTTP/GraphQL clients.
- **Secrets vault** — encrypted credential store with hardware-backed biometrics, credential proxies and an audit log.
- **Operations tools** — Docker/compose, Kubernetes (nodes, HPA, PDB, PV, crash-loop and stale-resource views), systemd timers, cron editing, host health and posture checks, fleet monitoring and CI/CD helpers.
- **Automation & integrations** — MCP server support, webhooks, scheduled jobs and an import path for existing SSH configs.
- **Localized UI** — English and Simplified Chinese.
- **Auto-update** — signed updates via `electron-updater`.

## Requirements

- Node.js >= 20
- npm

## Development

```bash
npm install
npm run dev
```

Other scripts:

```bash
npm run build        # bundle main, preload and renderer with electron-vite
npm run typecheck    # TypeScript checks for node and web targets
npm run lint         # ESLint
npm run pack         # build + unpacked app via electron-builder
npm run dist:win     # Windows unpacked build
```

## Project layout

```
src/main        Electron main process (services, sidecars, IPC handlers)
src/preload     Context-isolated preload bridge
src/renderer    React 19 UI
src/shared      Platform-neutral logic and models shared by all processes
scripts/        Binary build helpers (netd, addyd, frpc, OpenVPN, Wintun)
resources/bin   Tunnel and VPN engine binaries, fetched by hash (see manifest.json)
patches/        patch-package patches
```

Tunnel engines and native helpers are not committed; `resources/bin/manifest.json` records the SHA-256 and version of each binary a clone is expected to provide.

## License

MIT — see [LICENSE](LICENSE). Bundled third-party components and their licenses are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
