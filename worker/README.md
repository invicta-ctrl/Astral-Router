---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Router Cloud Worker
## For Humans
- Cloudflare Worker deployment serving remote Astral Router MCP endpoints over the custom domain.
- Never commit live tokens, tunnel UUIDs, or secret bindings here.

## For Astral System
- Remote stateless routing edge; preserve custom domain routing intact during local tunnel maintenance.
- Keep public repo hygiene clean across all Worker source and Wrangler templates.
