#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Rewrites docs/verification-status.md. Run after editing a verification.json;
// `sync:tool-definition-hashes` already runs it when hashes move.

import { writeFileSync } from "node:fs";
import { STATUS_DOC_PATH, renderVerificationStatus } from "../lib/verification-status.mjs";

writeFileSync(STATUS_DOC_PATH, renderVerificationStatus());
console.log(`Wrote ${STATUS_DOC_PATH}`);
