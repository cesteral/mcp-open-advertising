// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Child process of compare-releases.mjs: reads ONE checkout and writes JSON.
//
//   node capture.mjs wire  <checkout> <out.json>   what each built server advertises
//   node capture.mjs graph <checkout> <out.json>   which code each tool reaches
//
// Separate processes because two releases' servers must not share a module
// graph, and because the type checker holds about 3 GB per checkout.

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, checkout, out] = process.argv.slice(2);
const root = resolve(checkout);

async function wire() {
  // The checkout's own harness, so its servers meet the SDK they were built with.
  const harness = join(root, "scripts", "lib", "fleet-snapshot.mjs");
  if (!existsSync(harness))
    throw new Error("This ref predates scripts/lib/fleet-snapshot.mjs and cannot be compared.");
  const { snapshotFleet } = await import(pathToFileURL(harness).href);
  return snapshotFleet();
}

async function graph() {
  const { buildSourceGraph } = await import("./source-graph.mjs");
  return buildSourceGraph(root);
}

const modes = { wire, graph };
if (!modes[mode]) throw new Error(`Unknown capture mode ${mode}`);
writeFileSync(out, JSON.stringify(await modes[mode]()));
// A booted server may hold timers open; everything is on disk by now.
process.exit(0);
