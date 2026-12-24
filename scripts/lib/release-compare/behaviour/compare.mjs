// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Compares what two releases did in the same calls. Pure: compare-behaviour.mjs
// records the calls, this builds the report, so tests need no release.
//
// WHAT IT MAY SAY. Agreement in every recorded call shows that those calls
// agree, not that the tool behaves the same: a tool with changed code stays
// `not_shown`. Only a reading of the change, given with --reviews and naming who
// read it, can turn that into `same_behaviour_shown`, and never against a
// recorded difference. A `changed` tool cannot be read away, and a reading can
// make any tool `changed`: a new refusal is a change that no older test makes.

export const BEHAVIOUR_VERSION = 1;

export const VERDICTS = Object.freeze(["changed", "not_shown", "same_behaviour_shown"]);

/** What a difference in one call is, most serious first. */
export const EFFECTS = Object.freeze([
  "accepted_now",
  "refused_now",
  "sends_other_content",
  "sends_more",
  "sends_less",
  "sends_in_another_order",
  "sends_query_in_another_order",
  "asks_another_confirmation",
  "answers_with_another_error",
  "answers_other_data",
  "answers_other_text",
]);

const MINUTE = 60_000;
const UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const ISO = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?(?:Z|[+-]\\d\\d:?\\d\\d)";
const MILLISECONDS = "\\d{13}";
const sortedEntries = (o) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
/** What a run can make up: a random id, or a moment taken from the clock. */
const MADE_UP = new RegExp(`\\b(?:(${UUID})|(${ISO})|(${MILLISECONDS}))\\b`, "g");

/** The ids and moments in a recorded call, as written. */
export const madeUpIn = (call) => new Set(JSON.stringify(call).match(MADE_UP) ?? []);

/**
 * A moment as its distance from the call in steps of ten minutes, so "7 days ago"
 * is not "28 days ago". The odd shift keeps whole and half minutes, which is what
 * code adds to the clock, away from the edge of a step.
 */
function distance(ms, at) {
  const [from] = [at].flat().sort((a, b) => Math.abs(ms - a) - Math.abs(ms - b));
  const minutes = Math.round((ms - from + 103_000) / (10 * MINUTE)) * 10;
  return minutes === 0 ? "<now>" : `<now${minutes > 0 ? "+" : ""}${minutes}min>`;
}

/**
 * Random ids by a mark and moments by their distance from the call. What is in
 * `fixed` stays: two runs of one release share it, so no run made it up. `at` is the
 * time of the call, or several when the call had more than one clock: a moment is
 * measured from the nearest. Ids are numbered as they appear, in the order of the
 * keys, so an id sent twice is not two ids.
 */
export function withoutRunNoise(value, at, fixed = new Set(), ids = new Map()) {
  if (typeof value === "number")
    return /^\d{13}$/.test(String(value)) && !fixed.has(String(value))
      ? distance(value, at)
      : value;
  if (typeof value === "string")
    return value.replace(MADE_UP, (text, id, iso) => {
      if (fixed.has(text)) return text;
      if (id) {
        if (!ids.has(id)) ids.set(id, ids.size + 1);
        return `<uuid ${ids.get(id)}>`;
      }
      return distance(iso ? Date.parse(iso) : Number(text), at);
    });
  if (Array.isArray(value)) return value.map((v) => withoutRunNoise(v, at, fixed, ids));
  if (value && typeof value === "object")
    return Object.fromEntries(
      sortedEntries(value).map(([k, v]) => [
        k,
        typeof v === "number" && WAIT.test(k)
          ? Math.round(v / 1000) * 1000
          : withoutRunNoise(v, at, fixed, ids),
      ])
    );
  return value;
}

// A key may hold the separator.
const stepOf = (key) => key.replaceAll(".", "\u2024");
const keyOfStep = (step) => step.replaceAll("\u2024", ".");

/** Paths at which two plain values differ, down to the leaves. */
export function differingPaths(a, b, path = "$", out = []) {
  if (Object.is(a, b)) return out;
  const both = a && b && typeof a === "object" && typeof b === "object";
  if (!both || Array.isArray(a) !== Array.isArray(b)) out.push(path);
  else
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (!(k in a) || !(k in b)) out.push(`${path}.${stepOf(k)}`);
      else differingPaths(a[k], b[k], `${path}.${stepOf(k)}`, out);
  return out;
}

const keyOf = (c) => [c.file, c.test, c.ordinal, c.tool].join("\u0000");
const same = (a, b) => differingPaths(a, b).length === 0;
const isError = (c) => "error" in c || c.result?.isError === true;

const OBSERVED = ["result", "error", "requests", "prompts"];
const pick = (c) => Object.fromEntries(OBSERVED.filter((k) => k in c).map((k) => [k, c[k]]));

/** A wait computed from the clock moves by milliseconds between runs. */
const WAIT = /(wait|after)ms$/i;

const nameOf = (pair) => pair.split("=")[0];
/** Parameters by name. The values of one name keep their order, which can mean something. */
const byName = (query) =>
  query
    .split("&")
    .map((pair, i) => [nameOf(pair), i, pair])
    .sort(([a, i], [b, j]) => (a < b ? -1 : a > b ? 1 : i - j))
    .map(([, , pair]) => pair)
    .join("&");

/** Every URL in `value`, in its texts too, with its query in one order. */
export function sortedQueries(value) {
  if (typeof value === "string")
    return value.replace(
      /(https?:\/\/[^\s"'<>\\?#]*)\?([^\s"'<>\\#]+)/g,
      (_, url, query) => `${url}?${byName(query)}`
    );
  if (Array.isArray(value)) return value.map(sortedQueries);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortedQueries(v)]));
  return value;
}

/** `value` with what lies at `paths` replaced by a mark, so it cannot differ. */
function without(value, paths) {
  for (const path of paths) {
    const keys = path.split(".").slice(1).map(keyOfStep);
    const last = keys.pop();
    const holder = keys.reduce((v, k) => v?.[k], value);
    if (holder && typeof holder === "object" && last in holder) holder[last] = "<varies>";
  }
  return value;
}

/** `POST /path`, without host or ids, to show what kind of request it was. */
export const shapeOf = (r) => `${r.method} ${new URL(r.url).pathname.replace(/\d{4,}/g, "{id}")}`;

const sortedKeys = (v) =>
  Array.isArray(v)
    ? v.map(sortedKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sortedKeys(v[k])])
        )
      : v;

/** How two observed calls, `x` of the older and `y` of the newer release, differ. */
export function effectsOf(x, y) {
  const effects = new Set();
  const paths = differingPaths(x, y);
  if (paths.length === 0) return { effects: [], paths };
  const under = (k) => paths.filter((p) => p === `$.${k}` || p.startsWith(`$.${k}.`));
  if (isError(x) && !isError(y)) effects.add("accepted_now");
  if (!isError(x) && isError(y)) effects.add("refused_now");
  if (under("requests").length) {
    const [p, q] = [x.requests, y.requests].map((r) => r.map((e) => JSON.stringify(sortedKeys(e))));
    const left = [...q];
    const missing = p.filter((e) => {
      const i = left.indexOf(e);
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
    effects.add(
      missing.length && left.length
        ? "sends_other_content"
        : missing.length
          ? "sends_less"
          : left.length
            ? "sends_more"
            : "sends_in_another_order"
    );
  }
  if (under("prompts").length) effects.add("asks_another_confirmation");
  const answer = [...under("result"), ...under("error")];
  if (answer.length && isError(x) === isError(y))
    effects.add(
      isError(x)
        ? "answers_with_another_error"
        : answer.every((p) => /^\$\.result\.content(\.|$)/.test(p))
          ? "answers_other_text"
          : "answers_other_data"
    );
  return { effects: EFFECTS.filter((e) => effects.has(e)), paths };
}

/** Calls by place in their suite. A place can come twice: tests may share a name. */
function byPlace(calls) {
  const places = new Map();
  for (const c of calls ?? []) {
    let key = keyOf(c);
    for (let n = 1; places.has(key); n++) key = `${keyOf(c)}\u0000${n}`;
    places.set(key, c);
  }
  return places;
}

/** One suite of calls run on both releases, and once more on both as control. */
function compareSuite(tests, runs, controls) {
  const [x, y] = runs.map(byPlace);
  const [x2, y2] = (controls ?? []).map(byPlace);
  const rows = [];
  for (const key of new Set([...x.keys(), ...y.keys()])) {
    const [a, b] = [x.get(key), y.get(key)];
    const any = a ?? b;
    const row = { tests, file: any.file, test: any.test, ordinal: any.ordinal, tool: any.tool };
    if (!a || !b) {
      rows.push({ ...row, only: a ? "older" : "newer" });
      continue;
    }
    // Per release: its call, what it made up, and what varies between its own two runs.
    const [older, newer] = [
      [a, x2?.get(key)],
      [b, y2?.get(key)],
    ].map(([c, again]) => {
      const written = madeUpIn(c);
      // Without a second run nothing is known to be made up, so all of it counts.
      const other = again ? madeUpIn(again) : written;
      const fixed = new Set([...written].filter((t) => other.has(t)));
      const clean = (call) => withoutRunNoise(pick(call), call.at, fixed);
      return {
        input: withoutRunNoise(c.input, c.at, fixed),
        clean: clean(c),
        varies: again ? differingPaths(sortedQueries(clean(c)), sortedQueries(clean(again))) : [],
      };
    });
    if (!same(older.input, newer.input)) {
      rows.push({ ...row, otherInput: true });
      continue;
    }
    // Only what varies in both. A value that varies in one release and stands still
    // in the other is a difference: a key made anew each time against a constant one.
    const varies = older.varies.filter((p) => newer.varies.includes(p));
    const [p, q] = [older, newer].map((c) => without(sortedQueries(c.clean), varies));
    const differs = effectsOf(p, q);
    if (!differs.effects.some((e) => e.startsWith("sends_"))) {
      const [r, s] = [older, newer].map((c) => without(structuredClone(c.clean), varies).requests);
      if (!same(r, s)) {
        differs.effects.push("sends_query_in_another_order");
        differs.paths.push("$.requests");
      }
    }
    rows.push({
      ...row,
      ...differs,
      unstable: varies,
      accepted: !isError(p),
      sent: p.requests.length,
      input: a.input,
      older: p,
      newer: q,
    });
  }
  // Test files finish in any order.
  return rows.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
}

const tally = (rows) => {
  const out = {};
  for (const r of rows) for (const e of r.effects) out[e] = (out[e] ?? 0) + 1;
  return Object.fromEntries(EFFECTS.filter((e) => out[e]).map((e) => [e, out[e]]));
};

/** The clearest calls to look at: one per kind of difference. */
function examplesFor(rows) {
  const seen = new Set();
  const picked = [];
  for (const r of rows) {
    const kind = `${r.effects.join()}|${r.paths.length > 3 ? "many" : r.paths.join()}`;
    if (seen.has(kind) || picked.length >= 6) continue;
    seen.add(kind);
    const brief = (c) => ({
      answer: isError(c)
        ? { error: c.error?.message ?? c.result?.content?.[0]?.text ?? "error" }
        : "accepted",
      requests: c.requests.map(shapeOf),
    });
    picked.push({
      call: `${r.file} > ${r.test} [${r.ordinal}]`,
      tests: r.tests,
      effects: r.effects,
      differsAt: r.paths.slice(0, 12),
      older: brief(r.older),
      newer: brief(r.newer),
    });
  }
  return picked;
}

/**
 * @param {object} input
 * @param {Record<string, { fromTests, toTests, repeat, tools, notes }>} input.runs
 *   Per server: the older tests on both releases, the newer tests on both, the same
 *   four runs again in `repeat`, `tools`, logic name -> tool names, and `notes`.
 * @param {object | null} input.comparison  release-comparison.json of the same commits.
 * @param {object | null} input.reviews  Who read each change, and what it does:
 *   { from, to, author, reviewer, tools: { name: { behaviour: "same" | "changed",
 *   reason, verify, sinceEvidence } } }. `from` and `to` are the two commits it is about.
 */
export function compareBehaviour({ from, to, runs, comparison, reviews }) {
  if (reviews && (reviews.from !== from.sha || reviews.to !== to.sha))
    throw new Error("The reviews are of other commits than the two compared");
  const nameIn = (role) => String(reviews?.[role] ?? "").trim();
  if (nameIn("reviewer") && !nameIn("author"))
    throw new Error("Reviews that name a reviewer must name their author too");
  const reviewed =
    nameIn("reviewer") !== "" &&
    nameIn("reviewer").toLowerCase() !== nameIn("author").toLowerCase();
  const listed = new Map((comparison?.tools ?? []).map((t) => [`${t.package}/${t.tool}`, t]));
  const unused = new Set(Object.keys(reviews?.tools ?? {}));
  const tools = [];
  const notes = [];
  for (const [pkg, run] of Object.entries(runs)) {
    const rows = [
      ...compareSuite("older", run.fromTests, run.repeat?.fromTests),
      ...compareSuite("newer", run.toTests, run.repeat?.toTests),
    ];
    notes.push(...(run.notes ?? []).map((n) => `${pkg}: ${n}`));
    const perTool = new Map();
    for (const r of rows) {
      const logic = r.tool.split("#")[1];
      const names = r.tool.startsWith("server#") ? [logic] : run.tools[logic];
      if (!names) notes.push(`${pkg}: ${r.tool} belongs to no advertised tool`);
      for (const n of names ?? []) perTool.set(n, [...(perTool.get(n) ?? []), r]);
    }
    const names = new Set([
      ...Object.values(run.tools).flat(),
      ...[...listed.values()].filter((t) => t.package === pkg).map((t) => t.tool),
    ]);
    for (const tool of [...names].sort()) {
      const all = perTool.get(tool) ?? [];
      const compared = all.filter((r) => r.effects);
      const differing = compared.filter((r) => r.effects.length > 0);
      const t = listed.get(`${pkg}/${tool}`);
      const review = reviews?.tools?.[tool];
      unused.delete(tool);
      const definitionMoved = Boolean(t && (t.hash.moved || !t.hash.from || !t.hash.to));
      if (review && !(["same", "changed"].includes(review.behaviour) && review.reason))
        throw new Error(`${tool}: a review needs a behaviour (same or changed) and a reason`);
      const verdict =
        differing.length > 0 || definitionMoved || review?.behaviour === "changed"
          ? "changed"
          : review?.behaviour === "same" && reviewed && t && compared.length
            ? "same_behaviour_shown"
            : "not_shown";
      if (review?.behaviour === "same" && verdict !== "same_behaviour_shown")
        notes.push(
          reviewed || differing.length || definitionMoved || !compared.length || !t
            ? `${tool}: the review says same behaviour, but the record does not support it`
            : `${tool}: its author says same behaviour, and nobody else has reviewed that`
        );
      if (verdict === "same_behaviour_shown" && !compared.some((r) => r.accepted))
        notes.push(`${tool}: shown the same, but no compared call was accepted`);
      if (verdict === "same_behaviour_shown" && all.length > compared.length)
        notes.push(
          `${tool}: shown the same, but ${all.length - compared.length} calls could not be compared`
        );
      const effects = tally(differing);
      const priorEvidence = priorEvidenceOf(
        t?.evidence.finding,
        verdict,
        String(review?.sinceEvidence ?? "").trim()
      );
      tools.push({
        package: pkg,
        tool,
        ...(t
          ? {
              write: t.write,
              governed: t.governed,
              change: t.change,
              ownCodeChanged: t.code.length > 0,
              liveEvidence: t.evidence.finding,
            }
          : {}),
        verdict,
        priorEvidence,
        needsRenewedVerification: priorEvidence !== "carries_over",
        reason:
          review && !(review.behaviour === "same" && verdict !== "same_behaviour_shown")
            ? review.reason
            : automaticReason(verdict, effects, compared.length, definitionMoved),
        ...(review?.verify ? { verify: review.verify } : {}),
        ...(priorEvidence === "carries_over" ? { sinceEvidence: review.sinceEvidence } : {}),
        ...(review ? { reviewedBy: reviews.reviewer ?? null } : {}),
        calls: {
          compared: compared.length,
          acceptedByOlder: compared.filter((r) => r.accepted).length,
          acceptedAndSentTheSame: compared.filter(
            (r) =>
              r.accepted &&
              r.sent > 0 &&
              !r.effects.some(
                (e) =>
                  e === "refused_now" ||
                  (e.startsWith("sends_") && e !== "sends_query_in_another_order")
              )
          ).length,
          differing: differing.length,
          inOneReleaseOnly: all.filter((r) => r.only).length,
          withOtherInput: all.filter((r) => r.otherInput).length,
          varyingByItself: compared.filter((r) => r.unstable.length > 0).length,
        },
        effects,
        examples: examplesFor(differing),
      });
    }
  }
  for (const name of unused) notes.push(`The review names ${name}, which was not compared`);
  return {
    behaviourVersion: BEHAVIOUR_VERSION,
    notice:
      "Recorded against simulated platforms. It shows how two releases answered the same calls; it does not show that a tool works on a live platform, and it is not verification evidence.",
    from,
    to,
    author: nameIn("author") || null,
    reviewer: reviewed ? nameIn("reviewer") : null,
    summary: {
      tools: tools.length,
      callsCompared: tools.reduce((n, t) => n + t.calls.compared, 0),
      byVerdict: Object.fromEntries(
        VERDICTS.map((v) => [v, tools.filter((t) => t.verdict === v).length])
      ),
    },
    limits: [
      "Only calls that a release's tests or published examples make are compared. A difference in any other call is not seen.",
      "The simulated platform answers as the test author expected, which may not be how the platform answers.",
      "Requests are recorded where the code hands them to fetch. A client library with another transport is seen by its answer only.",
      "The published examples are answered with nothing, an error or a malformed page, never with real data.",
      "The HTTP transport and its authentication are not run. A wait is seen only where an answer states it, to the second.",
      "The order of the keys in a JSON body is not compared, nor is the order of query parameters inside an answer.",
      "An id that a run makes up is replaced by a mark, and a moment by its distance from the call in steps of ten minutes, so a smaller shift in time is not seen.",
      "What else differs between two runs of the same release, in both releases, is left out of the comparison and counted as varyingByItself.",
      "The live-evidence ledger names a definition, not the build that was tested. Evidence carries over only where a reviewer has also read what changed since the live run.",
    ],
    notes: [...new Set(notes)].sort(),
    tools,
  };
}

/** What the live evidence recorded for the older release is worth on the newer one. */
function priorEvidenceOf(finding, verdict, sinceEvidence) {
  if (finding === "no_live_evidence") return "none";
  const heldOnOlder = finding?.startsWith("same_definition_");
  if (heldOnOlder) {
    if (verdict !== "same_behaviour_shown") return "void";
    // The ledger ties a run to a definition, not to a build. The older release may
    // itself behave differently from what was tested, and this did not compare that.
    return sinceEvidence ? "carries_over" : "recorded_on_an_earlier_build";
  }
  if (!finding) return "unknown";
  // On a build between the two: a person has to find out on which side of the change.
  if (finding.startsWith("recorded_between")) return "recorded_between";
  return finding === "already_out_of_date_before" ? "already_out_of_date" : "void";
}

function automaticReason(verdict, effects, compared, definitionMoved) {
  if (verdict === "changed")
    return [
      definitionMoved ? "The definition changed." : "",
      Object.keys(effects).length
        ? `Recorded differences: ${Object.entries(effects)
            .map(([e, n]) => `${e.replaceAll("_", " ")} (${n})`)
            .join(", ")}.`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
  return compared
    ? `No difference in ${compared} compared calls, which does not show that the behaviour is the same.`
    : "No call of this tool could be compared.";
}

/** The short per-tool file other programs read. */
export const verdictsOf = (report) => ({
  from: report.from,
  to: report.to,
  author: report.author,
  reviewer: report.reviewer,
  tools: report.tools.map((t) => ({
    package: t.package,
    tool: t.tool,
    verdict: t.verdict,
    reason: t.reason,
    needsRenewedVerification: t.needsRenewedVerification,
    priorEvidence: t.priorEvidence,
    ...(t.sinceEvidence ? { sinceEvidence: t.sinceEvidence } : {}),
    ...(t.verify ? { verify: t.verify } : {}),
  })),
});

/**
 * The published examples that were only told their session is gone. Such calls
 * answer alike in every release, so they would hide a difference.
 */
export const withoutSession = (calls) =>
  calls.filter(
    (c) =>
      c.tool.startsWith("server#") &&
      c.result?.isError &&
      JSON.stringify(c.result).includes("No services registered for session")
  );
