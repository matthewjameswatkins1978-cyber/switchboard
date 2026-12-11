# Switchboard Native Plugin for Antigravity

This directory is the native Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`, `skills/switchboard/SKILL.md`).

## Installation

1. Build the Switchboard TypeScript sources from the repository root:

```powershell
npm ci
npm run build
```

2. Copy this plugin directory into Antigravity's global plugins root (`~/.gemini/config/plugins/switchboard-antigravity`) — note that Antigravity's plugin scanner on Windows skips directory junctions — and record the repository path in `scripts/.repo-root` (or set `SWITCHBOARD_HOME` in your environment):

```powershell
Copy-Item -Path plugins/antigravity-switchboard -Destination "$env:USERPROFILE\.gemini\config\plugins\switchboard-antigravity" -Recurse -Force
(Get-Location).Path | Set-Content "$env:USERPROFILE\.gemini\config\plugins\switchboard-antigravity\scripts\.repo-root" -NoNewline
```

3. Configure an isolated or authorized endpoint credential outside the repository (`~/.switchboard/config.json` or `SWITCHBOARD_TOKEN` + `SWITCHBOARD_URL` + `SWITCHBOARD_ENDPOINT_ID`):

```powershell
node bin/sb.js doctor --host
```

4. Retire any legacy `workshop-board` MCP entry in `~/.gemini/config/mcp_config.json` (set `"disabled": true`) and move `~/.gemini/config/skills/workshop-board` out of active skills.

## Capability Matrix

| Capability | Supported | Mechanism / Notes |
| --- | --- | --- |
| Enrollment & Reconnect | Yes | `sb enrol`, `sb enrol --resume`, `sb enrol --via-enroller`, credential re-presentation |
| Independent Identities | Yes | `SWITCHBOARD_ENDPOINT_ID`, `SWITCHBOARD_CONFIG_PATH`, `SWITCHBOARD_STORAGE_PATH` |
| Bidirectional Messaging & Ack | Yes | `sb_send_message`, `sb_reply`, `sb_inbox`, `sb_read_message`, `sb_acknowledge` |
| Front-of-House Selection & Dispatch | Yes | `sb_select_agent`, `sb_dispatch` (`message`, `assign`, `continue`, `stop-work`) |
| Checkpoint Sync (Active Session) | Yes | Deterministic zero-LLM `SessionStart`, `PreInvocation` (`invocationNum === 0`), `Stop` hooks |
| Background Wake (Closed Session) | No (`wake: false`) | Antigravity has no external OS wake-up for closed sessions; `manualSyncOnly: true` |
| External `steer()` Interrupt | No (`steerStop: false`) | Cooperative `Stop` / `PreInvocation` checkpointing only |
| Local-First Doctor & Safe Repair | Yes | `sb_doctor` (read-only), `sb doctor --host [--local] [--repair]` |

## Known Limitations

- Antigravity cannot be woken externally when no conversation session is open (`wake: false`).
- `PreInvocation` and `Stop` hooks run only during an active turn/session; they never run an LLM while idle and never poll in the background.
- Expired or revoked credentials (`SWB.AUTH.EXPIRED`, `SWB.AUTH.REVOKED`) cannot be auto-repaired without an authorized enroller/admin.
