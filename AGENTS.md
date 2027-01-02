# AGENTS.md

Guidance for AI coding agents working in this repository lives in
[CLAUDE.md](CLAUDE.md). That file covers architecture patterns,
conventions, auth-mode rules, and the cross-cutting subsystems
(session services, tool-failure logging, report-CSV spill).

The public fleet overview — server list, API versions, and tool
counts — is in [README.md](README.md); ports, tool prefixes and
per-server metadata are in [registry.json](registry.json).

**This repo is public.** Name only the ad platforms. Never name an agency,
holding company, client or employer, and never include details of real
accounts used for testing (IDs, account names, identifying currency or
country), in code, docs, tests, commit messages or PR descriptions. The
full rule is "Public Repository: Name Only the Ad Platforms" in CLAUDE.md.

**Before changing anything**, read "Security and Authorization Rules" in
CLAUDE.md. Security findings stay private, and publishing, live verification
and deployment each need their own approval from the repository owner. Those rules do not restrict running your own copy
under the license.

This file exists so agents following the AGENTS.md convention
(e.g. non-Claude tooling) can find the guidance without guessing.
