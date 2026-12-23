#!/usr/bin/env node
// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// The fleet's server list, read from registry.json, for shell scripts and
// Cloud Build steps. Those used to carry their own copies of the list, and a
// server missing from one was silently never published, built or tested.
//
//   node scripts/fleet.mjs servers        every server, one package name per line, registry order
//   node scripts/fleet.mjs deployable     the stable servers only: what publish and deploy cover
//   node scripts/fleet.mjs selected <tfvars> [--require]
//                                         the connectors that environment provisions: its tfvars'
//                                         connector_selection, or every stable server when unset.
//                                         --require makes an unset selection an error (production)
//   node scripts/fleet.mjs port <package>  the package's default port
//
// Plain node, no dependencies: it runs before `pnpm install` in Cloud Build.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConnectorSelection, selectedConnectors } from "./lib/connector-selection.mjs";
import { checkStatuses, deployableServers } from "./lib/server-status.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const registry = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
const servers = registry.servers;

function fail(message) {
  process.stderr.write(`fleet: ${message}\n`);
  process.exit(2);
}

// A missing or unknown status must not silently drop a server from deploy
// (Terraform would plan to destroy its service): every subcommand refuses.
const statusErrors = checkStatuses(registry);
if (statusErrors.length) fail(`registry.json:\n  ${statusErrors.join("\n  ")}`);

const [command, arg, flag] = process.argv.slice(2);
switch (command) {
  case "servers":
    process.stdout.write(servers.map((s) => s.package).join("\n") + "\n");
    break;
  case "deployable":
    process.stdout.write(
      deployableServers(registry)
        .map((s) => s.package)
        .join("\n") + "\n"
    );
    break;
  case "selected": {
    if (!arg) fail("selected needs the path of a tfvars file");
    let text;
    try {
      text = readFileSync(arg, "utf8");
    } catch (error) {
      fail(`cannot read ${arg}: ${error.message}`);
    }
    try {
      const names = selectedConnectors(
        deployableServers(registry).map((s) => s.package),
        parseConnectorSelection(text),
        { require: flag === "--require" }
      );
      process.stdout.write(names.map((n) => `${n}\n`).join(""));
    } catch (error) {
      fail(`${arg}: ${error.message}`);
    }
    break;
  }
  case "port": {
    const server = servers.find((s) => s.package === arg);
    if (!server) fail(`unknown server ${arg ?? "(none)"}; see registry.json`);
    if (!Number.isInteger(server.port)) fail(`${arg} has no port in registry.json`);
    process.stdout.write(`${server.port}\n`);
    break;
  }
  default:
    fail("usage: fleet.mjs servers | deployable | selected <tfvars> [--require] | port <package>");
}
