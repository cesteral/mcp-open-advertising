// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Which Cloud Run revisions are serving a service, with what share of traffic
// and which image digest each runs. Used by scripts/deploy.sh to record the
// state a rollback returns to.
//
// The latest ready revision is not always the serving one: a service can keep
// traffic on an older revision (a pinned traffic split, a failed rollout) while
// a newer one sits ready. So the record is built from the service's traffic
// allocation, and the latest ready and latest created revisions are recorded
// beside it, never used as a stand-in.
//
// Input is `gcloud run ... describe --format=json` output. Reads only.
//
// CLI (used by deploy.sh):
//   serving-revisions.mjs traffic  <service.json>                 revision names serving traffic, one per line
//   serving-revisions.mjs assemble <service.json> <revisions-dir> the record for one service, as JSON
//   serving-revisions.mjs summary  <record.json>                  human-readable lines

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIGEST = /sha256:[0-9a-f]{64}/;

/** The traffic allocation of a service, `latestRevision` targets resolved to a name. */
export function trafficOf(service) {
  const status = service?.status ?? {};
  const latestReady = status.latestReadyRevisionName ?? "";
  const latestCreated = status.latestCreatedRevisionName ?? "";
  const entries = (status.traffic ?? [])
    .map((t) => ({
      revision: t.revisionName || (t.latestRevision ? latestReady : ""),
      percent: Number(t.percent ?? 0),
      tag: t.tag ?? "",
      viaLatest: Boolean(t.latestRevision),
    }))
    .filter((t) => t.percent > 0);
  return { latestReady, latestCreated, entries };
}

/** The digest a revision runs, as Cloud Run fixed it when the revision was created. */
export function digestOfRevision(revision) {
  const candidates = [
    revision?.status?.imageDigest,
    ...(revision?.status?.containerStatuses ?? []).map((c) => c?.imageDigest),
  ];
  for (const c of candidates) {
    const m = typeof c === "string" ? c.match(DIGEST) : null;
    if (m) return m[0];
  }
  return "";
}

const GOVERNANCE_ENV = ["GOVERNANCE_TOKEN_MODE", "GOVERNANCE_JTI_STORE"];

/** The two plain settings that say whether decision tokens are enforced and replay-protected. */
export function governanceOf(revision) {
  const env = revision?.spec?.containers?.[0]?.env ?? [];
  const out = {};
  for (const name of GOVERNANCE_ENV) {
    const e = env.find((x) => x?.name === name);
    out[name] = e && typeof e.value === "string" ? e.value : "";
  }
  return out;
}

const imageOfRevision = (revision) =>
  revision?.spec?.containers?.[0]?.image ??
  revision?.spec?.template?.spec?.containers?.[0]?.image ??
  "";

/**
 * @param {object} service  `gcloud run services describe --format=json`
 * @param {Record<string, object>} revisions  revision name -> `gcloud run revisions describe --format=json`
 */
export function assemblePrevious(service, revisions) {
  const { latestReady, latestCreated, entries } = trafficOf(service);
  const byRevision = new Map();
  for (const e of entries) {
    const row = byRevision.get(e.revision) ?? { revision: e.revision, percent: 0, tags: [] };
    row.percent += e.percent;
    if (e.tag) row.tags.push(e.tag);
    byRevision.set(e.revision, row);
  }
  const serving = [...byRevision.values()].map((row) => {
    const rev = revisions[row.revision];
    return {
      ...row,
      image: imageOfRevision(rev),
      digest: row.revision ? digestOfRevision(rev) : "",
      governance: governanceOf(rev),
    };
  });
  const specImage = service?.spec?.template?.spec?.containers?.[0]?.image ?? "";
  const only = serving.length === 1 && serving[0].percent === 100 ? serving[0] : null;
  let digestRef = "";
  let note = "";
  if (!service?.status) note = "the service could not be read";
  else if (serving.length === 0) note = "no revision is serving traffic";
  else if (!only) note = "traffic is split across revisions or tags; roll back by hand";
  else if (!only.digest) note = "the serving revision reports no image digest";
  else if (!only.image) note = "the serving revision reports no image";
  else {
    const repo = only.image.split("@")[0].replace(/:[^/:]+$/, "");
    digestRef = `${repo}@${only.digest}`;
  }
  return {
    image: only?.image || specImage,
    revision: only?.revision ?? "",
    digest: only?.digest ?? "",
    digestRef,
    serving,
    latestReadyRevision: latestReady,
    latestCreatedRevision: latestCreated,
    latestReadyIsServing: serving.some((s) => s.revision === latestReady && latestReady !== ""),
    note,
  };
}

export function summaryLines(name, prev) {
  if (prev.serving.length === 0) return [`${name}: ${prev.note || "not deployed"}`];
  const lines = prev.serving.map(
    (s) =>
      `${name}: ${s.percent}% ${s.revision}${s.tags.length ? ` (${s.tags.join(",")})` : ""} ${s.digest || "no digest"} token mode ${s.governance?.GOVERNANCE_TOKEN_MODE || "unset"}, jti store ${s.governance?.GOVERNANCE_JTI_STORE || "unset"}`
  );
  if (!prev.latestReadyIsServing && prev.latestReadyRevision) {
    lines.push(`${name}: latest ready revision ${prev.latestReadyRevision} is NOT serving`);
  }
  if (prev.note) lines.push(`${name}: ${prev.note}`);
  return lines;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "traffic") {
    const names = new Set(
      trafficOf(readJson(a))
        .entries.map((e) => e.revision)
        .filter(Boolean)
    );
    process.stdout.write([...names].join("\n"));
  } else if (cmd === "assemble") {
    const service = readJson(a);
    const { entries } = trafficOf(service);
    const revisions = {};
    for (const e of entries)
      if (e.revision) revisions[e.revision] = readJson(join(b, `${e.revision}.json`));
    process.stdout.write(JSON.stringify(assemblePrevious(service, revisions)));
  } else if (cmd === "summary") {
    const rec = readJson(a) ?? {};
    for (const [name, prev] of Object.entries(rec)) {
      for (const line of summaryLines(name, prev)) process.stdout.write(`${line}\n`);
    }
  }
}
