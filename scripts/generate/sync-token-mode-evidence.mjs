#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Rewrites docs/governance/token-mode-evidence.md. Run after changing the
// decision-token default, a governance_token_* Terraform default, or the
// stable server list.

import { writeFileSync } from "node:fs";
import { EVIDENCE_DOC_PATH, renderTokenModeEvidence } from "../lib/token-mode-evidence.mjs";

writeFileSync(EVIDENCE_DOC_PATH, renderTokenModeEvidence());
console.log(`Wrote ${EVIDENCE_DOC_PATH}`);
