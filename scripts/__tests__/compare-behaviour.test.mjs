import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  compareBehaviour,
  effectsOf,
  sortedQueries,
  verdictsOf,
  withoutRunNoise,
} from "../lib/release-compare/behaviour/compare.mjs";
import { instrument } from "../lib/release-compare/behaviour/plugin.mjs";
import { renderBehaviour } from "../lib/release-compare/behaviour/render.mjs";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const request = (extra = {}) => ({
  method: "POST",
  url: "https://api.example.com/v1/items/123456",
  headers: {},
  body: { "<json>": { id: "1" } },
  ...extra,
});
const call = (extra = {}) => ({
  file: "a.test.ts",
  test: "writes",
  ordinal: 0,
  at: NOW,
  tool: "write#writeLogic",
  input: { id: "1" },
  result: { ok: true },
  requests: [request()],
  prompts: [],
  ...extra,
});
const FINDING = "same_definition_code_changed";
const listed = (extra = {}) => ({
  package: "alpha-mcp",
  tool: "alpha_write",
  write: true,
  governed: true,
  change: "code_changed",
  hash: { from: "a", to: "a", moved: false },
  code: [{}],
  evidence: { finding: FINDING },
  ...extra,
});

/** One tool: `older` and `newer` are its calls in the two releases. */
function compare(older, newer, { tool = {}, review, reviewer = "R", repeat, ...extra } = {}) {
  return compareBehaviour({
    from: { ref: "old", sha: "a".repeat(40) },
    to: { ref: "new", sha: "b".repeat(40) },
    runs: {
      "alpha-mcp": {
        tools: { writeLogic: ["alpha_write"] },
        fromTests: [older, newer],
        toTests: [older, newer],
        repeat: repeat ?? [older, newer],
      },
    },
    comparison: { tools: [listed(tool)] },
    reviews: review ? { reviewer, tools: { alpha_write: review } } : null,
    ...extra,
  });
}
const SAME = { behaviour: "same", reason: "read the change" };
const only = (report) => report.tools[0];

describe("the verdict", () => {
  it("does not take equal calls for equal behaviour", () => {
    const tool = only(compare([call()], [call()]));
    expect(tool).toMatchObject({
      verdict: "not_shown",
      needsRenewedVerification: true,
      priorEvidence: "void",
    });
    expect(tool.reason).toMatch(/does not show that the behaviour is the same/);
  });

  it("needs both equal calls and a named reviewer to carry evidence over", () => {
    expect(only(compare([call()], [call()], { review: SAME }))).toMatchObject({
      verdict: "same_behaviour_shown",
      needsRenewedVerification: false,
      priorEvidence: "carries_over",
      reviewedBy: "R",
    });
    expect(only(compare([call()], [call()], { review: SAME, reviewer: "" })).verdict).toBe(
      "not_shown"
    );
    expect(only(compare([], [], { review: SAME })).verdict).toBe("not_shown");
  });

  it.each([
    ["a recorded difference", call({ result: { ok: false } }), {}],
    ["a moved definition", call(), { hash: { from: "a", to: "b", moved: true } }],
  ])("lets %s win over a review that says same", (_, newer, tool) => {
    const report = compare([call()], [newer], { review: SAME, tool });
    expect(only(report)).toMatchObject({ verdict: "changed", needsRenewedVerification: true });
    expect(report.notes).toContain(
      "alpha_write: the review says same behaviour, but the record does not support it"
    );
  });

  it("takes a reviewer's word that equal calls hide a change", () => {
    const review = { behaviour: "changed", reason: "other input is refused", verify: "send one" };
    const report = compare([call()], [call()], { review });
    expect(only(report)).toMatchObject({ verdict: "changed", verify: "send one" });
    expect(verdictsOf(report).tools[0]).toEqual({
      package: "alpha-mcp",
      tool: "alpha_write",
      verdict: "changed",
      reason: "other input is refused",
      needsRenewedVerification: true,
      priorEvidence: "void",
      verify: "send one",
    });
  });

  it("refuses a review without a reason or with another behaviour", () => {
    for (const review of [{ behaviour: "same" }, { behaviour: "safe", reason: "x" }])
      expect(() => compare([call()], [call()], { review })).toThrow(/needs a behaviour/);
  });

  it.each([
    ["no_live_evidence", "none", "none"],
    ["same_definition_no_change_detected", "carries_over", "void"],
    ["already_out_of_date_before", "already_out_of_date", "already_out_of_date"],
    ["definition_no_longer_matches", "void", "void"],
    ["recorded_between_and_code_changed", "recorded_between", "recorded_between"],
  ])("%s: worth %s when shown the same, %s otherwise", (finding, shown, otherwise) => {
    const tool = { evidence: { finding } };
    expect(only(compare([call()], [call()], { tool, review: SAME })).priorEvidence).toBe(shown);
    expect(only(compare([call()], [call()], { tool })).priorEvidence).toBe(otherwise);
  });

  it("asks for verification of a tool the release comparison does not know", () => {
    const report = compare([call()], [call()], { comparison: null, review: SAME });
    expect(only(report)).toMatchObject({
      priorEvidence: "unknown",
      needsRenewedVerification: true,
    });
  });

  it("names a review of a tool that was not compared", () => {
    const reviews = { reviewer: "R", tools: { gone: SAME } };
    expect(compare([call()], [call()], { reviews }).notes).toContain(
      "The review names gone, which was not compared"
    );
  });
});

describe("which calls count", () => {
  it("leaves out calls only one release made or that got other input", () => {
    const report = compare(
      [call(), call({ ordinal: 1 })],
      [call({ input: { id: "2" } }), call({ ordinal: 2 })]
    );
    // Two suites, the older and the newer tests.
    expect(only(report).calls).toMatchObject({
      compared: 0,
      inOneReleaseOnly: 4,
      withOtherInput: 2,
    });
    expect(only(report)).toMatchObject({
      verdict: "not_shown",
      reason: "No call of this tool could be compared.",
    });
  });

  it("does not count what varies between two runs of one release", () => {
    const at = (n, other = "same") => call({ result: { n, other } });
    const repeat = [[at(9)], [at(8)]];
    const quiet = only(compare([at(1)], [at(2)], { repeat }));
    expect(quiet.calls).toMatchObject({ differing: 0, varyingByItself: 2 });
    expect(
      only(compare([at(1)], [at(2, "new")], { repeat: [[at(9)], [at(8, "new")]] })).calls.differing
    ).toBe(2);
  });

  it("says when a call belongs to no advertised tool", () => {
    const stray = call({ tool: "x#otherLogic" });
    expect(compare([stray], [stray]).notes).toEqual([
      "alpha-mcp: x#otherLogic belongs to no advertised tool",
    ]);
  });

  it("counts a call through the server for the tool it names", () => {
    const served = call({ tool: "server#alpha_write" });
    expect(only(compare([served], [served])).calls.compared).toBe(2);
  });
});

describe("what differs", () => {
  const failed = { result: undefined, error: { message: "no" } };
  const view = ({ result, error, requests, prompts }) => ({
    ...(error ? { error } : { result }),
    requests,
    prompts,
  });
  const effects = (a, b) => effectsOf(view(call(a)), view(call(b))).effects;
  const other = request({ body: { "<json>": { id: "2" } } });
  it.each([
    ["refused_now", {}, failed],
    ["accepted_now", failed, {}],
    ["sends_other_content", {}, { requests: [other] }],
    ["sends_more", {}, { requests: [request(), other] }],
    ["sends_less", {}, { requests: [] }],
    ["sends_in_another_order", { requests: [request(), other] }, { requests: [other, request()] }],
    ["asks_another_confirmation", {}, { prompts: ["sure?"] }],
    ["answers_other_data", {}, { result: { ok: false } }],
    ["answers_with_another_error", failed, { ...failed, error: { message: "never" } }],
    [
      "answers_other_text",
      { result: { content: [{ text: "a" }] } },
      { result: { content: [{ text: "b" }] } },
    ],
  ])("%s", (effect, a, b) => expect(effects(a, b)).toEqual([effect]));

  it("takes a returned error for a refusal, like a thrown one", () => {
    expect(effects({}, { result: { ok: true, isError: true } })).toContain("refused_now");
  });

  it("does not compare the order of keys in a body", () => {
    const body = (json) => ({ requests: [request({ body: { "<json>": json } })] });
    expect(effects(body({ a: 1, b: 2 }), body({ b: 2, a: 1 }))).toEqual([]);
  });

  it("finds a difference under a key that holds a dot", () => {
    const at = (n) => [call({ result: { "a.b": n, c: 1 } })];
    expect(only(compare(at(1), at(2))).calls.differing).toBe(2);
    // And leaves only that key out when it varies by itself.
    const quiet = compare(at(1), at(2), { repeat: [at(3), at(4)] });
    expect(only(quiet).calls.differing).toBe(0);
  });

  it("reports a query in another order as that, and another value as content", () => {
    const get = (query) => [
      call({ requests: [request({ method: "GET", url: `https://a.example/x?${query}` })] }),
    ];
    expect(only(compare(get("a=1&b=2"), get("b=2&a=1"))).effects).toEqual({
      sends_query_in_another_order: 2,
    });
    expect(only(compare(get("a=1&b=2"), get("a=1&b=3"))).effects).toEqual({
      sends_other_content: 2,
    });
    expect(sortedQueries("GET https://a.example/x?b=2&a=1 failed")).toBe(
      "GET https://a.example/x?a=1&b=2 failed"
    );
  });
});

describe("noise of the run", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  it("hides random ids and the moment of the run, and nothing else", () => {
    expect(withoutRunNoise(`x ${ID}`, NOW)).toBe("x <uuid>");
    expect(withoutRunNoise(ID, NOW, new Set([ID]))).toBe(ID);
    expect(withoutRunNoise([NOW + 5, "2026-01-10T00:00:01Z", String(NOW)], NOW)).toEqual([
      "<now>",
      "<now>",
      "<now>",
    ]);
    const fixed = [5, "2020-01-01T00:00:00Z", "2026-01-10", "1234567890123"];
    expect(withoutRunNoise(fixed, NOW)).toEqual(fixed);
    expect(withoutRunNoise({ waitMs: 59_990, limit: 59_990 }, NOW)).toEqual({
      waitMs: 60_000,
      limit: 59_990,
    });
  });

  it("sees another entity id even when it is a UUID", () => {
    const at = (id) => [call({ result: { id } })];
    const next = ID.replace("0f", "1f");
    expect(only(compare(at(ID), at(next))).calls.differing).toBe(2);
    // Each run of one release makes a new one: random.
    const repeat = [at(ID.replace("0f", "2f")), at(ID.replace("0f", "3f"))];
    expect(only(compare(at(ID), at(next), { repeat })).calls.differing).toBe(0);
  });
});

describe("the summary", () => {
  it("puts silent write changes first and keeps the limits", () => {
    const text = renderBehaviour(
      compare([call()], [call({ requests: [] })], {
        review: { behaviour: "changed", reason: "a | b", verify: "send one" },
      })
    );
    expect(text).toContain("## Write tools with changed code under the same definition");
    expect(text).toContain("sends less (2)");
    expect(text).toContain("a \\| b Verify: send one");
    expect(text).toContain("it is not verification evidence");
    expect(text).toContain("## Limits");
  });

  it("sorts the other tools into their own sections", () => {
    const title = (tool) =>
      renderBehaviour(compare([call()], [call()], { tool })).match(/^## .*/m)[0];
    expect(title({ write: false })).toMatch(/^## Read tools/);
    expect(title({ change: "definition_changed" })).toBe("## Tools with a changed definition");
    expect(title({ change: "shared_runtime_changed", code: [] })).toBe("## All other tools");
  });
});

describe("the recorder", () => {
  const FILE = "/x/src/mcp-server/tools/definitions/get-item.tool.ts";
  it("wraps every exported logic of a tool file, and no other file", () => {
    const code = "export async function getItemLogic(a) {}\nexport function plainLogic() {}";
    const text = instrument(code, `${FILE}?v=1`);
    expect(text).toContain(
      'getItemLogic = globalThis.__recordTool("get-item#getItemLogic", getItemLogic);'
    );
    expect(text).toContain('__recordTool("get-item#plainLogic"');
    expect(instrument(code, "/x/src/services/a.ts")).toBeNull();
    expect(instrument("export const a = 1;", FILE)).toBeNull();
  });

  const dir = mkdtempSync(join(tmpdir(), "compare-behaviour-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const recorded = () =>
    readdirSync(dir)
      .flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n"))
      .map((l) => JSON.parse(l))
      .filter((c) => c.test === expect.getState().currentTestName);

  it("records requests, prompts and the answer, and changes none of them", async () => {
    vi.stubEnv("BEHAVIOUR_OUT", join(dir, "trace"));
    const before = globalThis.fetch;
    const { plain } = await import("../lib/release-compare/behaviour/setup.mjs");
    try {
      // Nothing that a test left unstubbed gets out.
      await expect(globalThis.fetch("https://api.example.com/")).rejects.toThrow(/no network/);
      const stub = vi.fn(async () => new globalThis.Response("{}"));
      globalThis.fetch = stub;
      const sdk = { elicitInput: async () => "yes" };
      const logic = globalThis.__recordTool("t#tLogic", async (input, _context, ctx) => {
        await globalThis.fetch("https://api.example.com/a", { method: "post", body: '{"b":1}' });
        const inner = globalThis.__recordTool("u#uLogic", () =>
          globalThis.fetch("https://b.example/")
        );
        await inner({});
        return { said: await ctx.elicitInput({ message: "sure?" }), id: input.id };
      });
      expect(await logic({ id: "1" }, {}, sdk)).toEqual({ said: "yes", id: "1" });
      const failing = globalThis.__recordTool("t#tLogic", async () => {
        throw new RangeError("too much");
      });
      await expect(failing({}, {}, {})).rejects.toThrow(RangeError);
      expect(stub).toHaveBeenCalledTimes(2);
      expect(globalThis.fetch).toBe(stub);
      // A tool called by a tool is part of the outer call.
      expect(recorded()).toMatchObject([
        {
          tool: "t#tLogic",
          input: { id: "1" },
          result: { said: "yes", id: "1" },
          prompts: [{ message: "sure?" }],
          requests: [
            { method: "POST", url: "https://api.example.com/a", body: { "<json>": { b: 1 } } },
            { method: "GET", url: "https://b.example/" },
          ],
        },
        { error: { error: "RangeError", message: "too much" }, requests: [] },
      ]);
      expect(plain({ a: undefined, b: 1n, c: new Map([[1, NaN]]), d: [undefined] })).toEqual({
        b: "<1n>",
        c: { "<map>": [[1, "<NaN>"]] },
        d: ["<undefined>"],
      });
    } finally {
      globalThis.fetch = before;
      vi.unstubAllEnvs();
    }
  });
});

describe("the command", () => {
  const cli = (...args) =>
    spawnSync(process.execPath, ["scripts/generate/compare-behaviour.mjs", ...args], {
      encoding: "utf8",
    });
  it("fails without its arguments, and on something that is not a checkout", () => {
    expect(cli()).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") });
    const dir = mkdtempSync(join(tmpdir(), "compare-behaviour-test-"));
    try {
      expect(cli("--from-dir", dir, "--to-dir", dir, "--out", dir).status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
