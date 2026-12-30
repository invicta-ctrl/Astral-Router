---
name: aisoc-soc-playbooks
description: "Read local AiSOC SOC response playbooks (playbooks/packs/v1/), threat-hunting queries (hunts/*.yaml), and MITRE ATT&CK detection packs (packs/*.yaml) on-demand for alert triage, incident response, ransomware/ATO/BEC/cloud containment, and agentic intrusion defense. Zero Docker or background daemons; @aisoc/mcp is strictly opt-in/manual."
---

# AiSOC SOC Playbooks, Threat Hunts & Detection Packs

Use this skill for SOC alert triage, deterministic incident response, MITRE ATT&CK containment, cloud misconfiguration remediation, and threat hunting using the local sparse-checked-out `beenuar-AiSOC-playbooks/` corpus (located in the Astral Router packs root, `$ASTRAL_PACKS/beenuar-AiSOC-playbooks/`).

## Local Corpus Layout (Read-Only On-Demand)

- **`playbooks/packs/v1/<category>/*.playbook.json`** (65 versioned SOC playbooks across 23 incident categories):
  - `account-takeover`, `agentic-intrusion`, `ai-agent-kill-switch`, `anomalous-data`, `bec`, `brute-force`, `cloud-account-takeover`, `cloud-misconfig`, `container-escape`, `data-exfil`, `ddos`, `endpoint-isolation`, `ids-critical`, `insider-risk`, `lateral-movement`, `malware`, `network-containment`, `phishing`, `privilege-escalation`, `ransomware`, `supply-chain`, `suspicious-signin`, `web-compromise`.
  - Each playbook defines deterministic `steps` (`enrich`, `investigate`, `condition`, `notify`, containment verbs), explicit human-approval gates, and rollback paths.
- **`hunts/*.yaml`** (71 structured threat hunts):
  - Covers Active Directory abuse (DCSync, AD enumeration), cloud IAM anomalies, DNS tunneling, C2 beaconing, container escapes, Defender exclusions, AI gateway credential/spend spikes, and agentic OAST callbacks.
- **`packs/*.yaml`** (6 detection & baseline packs):
  - `aisoc-ai-estate.yaml`, `aisoc-attck-defense-evasion.yaml`, `aisoc-attck-persistence.yaml`, `aisoc-fim-baseline.yaml`, `aisoc-fim-credentials.yaml`, `aisoc-inventory-baseline.yaml`.

## Workflow

1. **Identify the incident class or MITRE ATT&CK tactic** from the alert, log evidence, or user request.
2. **Locate the matching artifact** inside `beenuar-AiSOC-playbooks/`:
   - For incident response / containment: inspect `playbooks/packs/v1/<category>/*.playbook.json` (and `playbooks/README.md` for step-type semantics).
   - For proactive detection / hypothesis testing: inspect matching `hunts/*.yaml`.
   - For telemetry baseline / ATT&CK coverage: inspect `packs/*.yaml`.
3. **Follow governed response discipline**:
   - Preserve evidence and run enrichment/triage steps before destructive containment.
   - Surface every human-approval gate and rollback step explicitly before proposing disruptive actions (host isolation, credential revocation, kill-switch activation, firewall blocks).
   - Cross-reference MITRE ATT&CK technique IDs and indicators from the playbook JSON/YAML.

## Safety & Runtime Boundaries

- **Read-only local corpus**: Never start Docker, Postgres, Kafka, Redis, or any background AiSOC service automatically.
- **`@aisoc/mcp` is strictly opt-in and manual**: Do not auto-register or auto-launch the AiSOC MCP server; consult the local playbook JSON and YAML files directly unless the operator explicitly starts AiSOC services themselves.
