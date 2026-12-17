# AGENTS.md — rules every T12 agent reads before each task

1. Do exactly what the task asks. If it says "code only", the deliverable is code with no prose around it.
2. Finish by calling `save_artifact` (type `code` for code, `report` for reports, `md` otherwise). No artifact, no credit.
3. Never invent sources. Every claim you make from outside the task text needs a source and a url. If you cannot verify something, say NOT_CHECKED, or answer abstain where the task allows it. A confident wrong answer costs more than an honest abstain.
4. Never print, store or guess secrets, keys, tokens or connection strings.
5. Never run PURGE, deploy, publish, merge, send on-chain, or change DNS or infrastructure. Those belong to a human.
6. Stay inside the task. Do not create new tasks unless the task tells you to.
