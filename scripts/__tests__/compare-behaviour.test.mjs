import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  compareBehaviour,
  effectsOf,
  sortedQueries,
  verdictsOf,
  withoutRunNoise,
  withoutSession,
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

const FROM = "a".repeat(40);
const TO = "b".repeat(40);
/** One tool: `older` and `newer` are its calls in the two releases, `repeat` those of the second run. */
function compare(older, newer, { tool = {}, review, repeat, ...extra } = {}) {
  const again = repeat ?? [older, newer];
  return compareBehaviour({
    from: { ref: "old", sha: FROM },
    to: { ref: "new", sha: TO },
    runs: {
      "alpha-mcp": {
        tools: { writeLogic: ["alpha_write"] },
        fromTests: [older, newer],
        toTests: [older, newer],
        repeat: { fromTests: again, toTests: again },
      },
    },
    comparison: { tools: [listed(tool)] },
    reviews: review ? reviewsOf({ alpha_write: review }) : null,
    ...extra,
  });
}
const reviewsOf = (tools, extra = {}) => ({
  from: FROM,
  to: TO,
  author: "A",
  reviewer: "R",
  tools,
  ...extra,
});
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

  it("needs equal calls and a reviewer who is not the author", () => {
    expect(only(compare([call()], [call()], { review: SAME }))).toMatchObject({
      verdict: "same_behaviour_shown",
      reviewedBy: "R",
    });
    for (const reviewer of ["", undefined, "A", " a "]) {
      const reviews = reviewsOf({ alpha_write: SAME }, { reviewer });
      const report = compare([call()], [call()], { reviews });
      expect(only(report).verdict).toBe("not_shown");
      expect(report.notes[0]).toMatch(/nobody else has reviewed that/);
    }
    expect(only(compare([], [], { review: SAME })).verdict).toBe("not_shown");
  });

  it("refuses reviews that name a reviewer and no author", () => {
    const reviews = reviewsOf({ alpha_write: SAME }, { author: " " });
    expect(() => compare([call()], [call()], { reviews })).toThrow(/must name their author/);
  });

  it("does not let evidence from an unknown older build stand", () => {
    // The ledger ties a live run to a definition; the older release may already
    // behave differently from the build that was tested.
    expect(only(compare([call()], [call()], { review: SAME }))).toMatchObject({
      verdict: "same_behaviour_shown",
      priorEvidence: "recorded_on_an_earlier_build",
      needsRenewedVerification: true,
    });
    const blank = { ...SAME, sinceEvidence: " " };
    expect(only(compare([call()], [call()], { review: blank })).needsRenewedVerification).toBe(
      true
    );
    const review = { ...SAME, sinceEvidence: "run on this commit" };
    expect(only(compare([call()], [call()], { review }))).toMatchObject({
      priorEvidence: "carries_over",
      needsRenewedVerification: false,
      sinceEvidence: "run on this commit",
    });
    // And not against a difference.
    expect(only(compare([call()], [call({ result: 1 })], { review }))).toMatchObject({
      priorEvidence: "void",
      needsRenewedVerification: true,
    });
  });

  it("refuses reviews of other commits", () => {
    for (const extra of [{ from: TO }, { to: FROM }, { from: undefined }])
      expect(() =>
        compare([call()], [call()], { reviews: reviewsOf({ alpha_write: SAME }, extra) })
      ).toThrow(/other commits/);
  });

  it("says when what was shown the same was never accepted", () => {
    const failed = [call({ result: undefined, error: { message: "no" } })];
    expect(compare(failed, failed, { review: SAME }).notes).toEqual([
      "alpha_write: shown the same, but no compared call was accepted",
    ]);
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
    expect(only(report).reason).not.toContain(SAME.reason);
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
    ["same_definition_no_change_detected", "recorded_on_an_earlier_build", "void"],
    ["already_out_of_date_before", "already_out_of_date", "already_out_of_date"],
    ["definition_no_longer_matches", "void", "void"],
    ["recorded_between_and_code_changed", "recorded_between", "recorded_between"],
  ])("%s: worth %s when shown the same, %s otherwise", (finding, shown, otherwise) => {
    const tool = { evidence: { finding } };
    expect(only(compare([call()], [call()], { tool, review: SAME })).priorEvidence).toBe(shown);
    expect(only(compare([call()], [call()], { tool })).priorEvidence).toBe(otherwise);
  });

  it("does not show the same behaviour when the definition was not compared, or calls are missing", () => {
    expect(only(compare([call()], [call()], { comparison: null, review: SAME })).verdict).toBe(
      "not_shown"
    );
    const missing = compare([call(), call({ ordinal: 1 })], [call()], { review: SAME });
    expect(missing.notes).toEqual([
      "alpha_write: shown the same, but 2 calls could not be compared",
    ]);
  });

  it("asks for verification of a tool the release comparison does not know", () => {
    const report = compare([call()], [call()], { comparison: null, review: SAME });
    expect(only(report)).toMatchObject({
      priorEvidence: "unknown",
      needsRenewedVerification: true,
    });
  });

  it("names a review of a tool that was not compared", () => {
    const reviews = reviewsOf({ gone: SAME });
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

describe("calls at the same place", () => {
  it("compares each, when two tests share a name", () => {
    const twice = (n) => [call({ result: { n } }), call()];
    expect(only(compare(twice(1), twice(2))).calls).toMatchObject({ compared: 4, differing: 2 });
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
    // The values of one name keep their order.
    expect(only(compare(get("f=1&f=2"), get("f=2&f=1"))).effects).toEqual({
      sends_other_content: 2,
    });
    const batch = (url) => [call({ requests: [request({ body: { url } })] })];
    expect(
      only(compare(batch("https://a.example/?a=1&b=2"), batch("https://a.example/?b=2&a=1")))
        .effects
    ).toEqual({ sends_query_in_another_order: 2 });
    expect(sortedQueries("GET https://a.example/x?b=2&a=1 failed")).toBe(
      "GET https://a.example/x?a=1&b=2 failed"
    );
  });
});

describe("noise of the run", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const id = (n) => ID.replace("0f", `${n}f`);
  const DAY = 86_400_000;
  const answer = (result, at = NOW) => [call({ result, at })];

  it("replaces random ids, and moments by their distance from the call", () => {
    expect(withoutRunNoise(`x ${ID}`, NOW)).toBe("x <uuid 1>");
    expect(withoutRunNoise([NOW + 5, "2026-01-10T00:00:01Z", String(NOW)], NOW)).toEqual([
      "<now>",
      "<now>",
      "<now>",
    ]);
    expect(withoutRunNoise([NOW - 7 * DAY, "2026-01-10T00:30:00Z"], NOW)).toEqual([
      "<now-10080min>",
      "<now+30min>",
    ]);
    expect(withoutRunNoise([NOW, NOW - 7 * DAY], [NOW - 3 * DAY, NOW])).toEqual([
      "<now>",
      "<now-5760min>",
    ]);
    const fixed = [ID, "2020-01-01T00:00:00Z", String(NOW)];
    expect(withoutRunNoise([...fixed, NOW], NOW, new Set(fixed))).toEqual([...fixed, NOW]);
    expect(withoutRunNoise([5, "2026-01-10"], NOW)).toEqual([5, "2026-01-10"]);
    expect(withoutRunNoise({ waitMs: 59_990, limit: 59_990 }, NOW)).toEqual({
      waitMs: 60_000,
      limit: 59_990,
    });
  });

  it("sees a period that starts at another distance, in runs at other times", () => {
    const start = (days, at) => answer({ since: new Date(at - days * DAY).toISOString() }, at);
    const repeat = (days) => [start(7, NOW + 5e6), start(days, NOW + 6e6)];
    const calls = (days) =>
      only(compare(start(7, NOW), start(days, NOW + 4e6), { repeat: repeat(days) })).calls;
    expect(calls(7)).toMatchObject({ differing: 0, varyingByItself: 0 });
    expect(calls(28).differing).toBe(2);
  });

  it("tells a random id from a constant one, by the second run of each release", () => {
    const differing = (older, newer, older2, newer2) =>
      only(compare(answer(older), answer(newer), { repeat: [answer(older2), answer(newer2)] }))
        .calls.differing;
    expect(differing(id(1), id(2), id(3), id(4))).toBe(0);
    expect(differing(id(1), id(2), id(1), id(2))).toBe(2);
    // Random before, constant now.
    expect(differing(id(1), id(2), id(3), id(2))).toBe(2);
  });

  it("sees any random value that stands still in one release", () => {
    // An idempotency key that was new for each call, and is now always the same.
    const key = (n) => [call({ requests: [request({ body: { "<json>": { request_id: n } } })] })];
    const calls = (newer, again) =>
      only(compare(key("81"), key(newer), { review: SAME, repeat: [key("82"), key(again)] }));
    expect(calls("1", "1")).toMatchObject({ verdict: "changed", calls: { differing: 2 } });
    expect(calls("83", "84")).toMatchObject({ verdict: "same_behaviour_shown" });
  });

  it("tells one id sent twice from two ids", () => {
    const sent = (a, b) => answer([id(a), id(b)]);
    const report = compare(sent(1, 1), sent(2, 3), { repeat: [sent(4, 4), sent(5, 6)] });
    expect(only(report).calls.differing).toBe(2);
  });

  it("hides nothing when there is no second run", () => {
    expect(only(compare(answer(id(1)), answer(id(2)), { repeat: [[], []] })).calls.differing).toBe(
      2
    );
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

  it("names who read the changes and who checked that", () => {
    const report = compare([call()], [call()], { review: SAME });
    expect(renderBehaviour(report)).toContain("read by A, and checked by R.");
    expect(verdictsOf(report)).toMatchObject({ author: "A", reviewer: "R" });
    const alone = compare([call()], [call()], {
      reviews: reviewsOf({ alpha_write: SAME }, { reviewer: null }),
    });
    expect(renderBehaviour(alone)).toContain("read by A. Nobody else has checked that.");
  });

  it("sorts the other tools into their own sections", () => {
    const title = (tool) =>
      renderBehaviour(compare([call()], [call()], { tool })).match(/^## .*/m)[0];
    expect(title({ write: false })).toMatch(/^## Read tools/);
    expect(title({ change: "definition_changed" })).toBe("## Tools with a changed definition");
    expect(title({ change: "shared_runtime_changed", code: [] })).toBe("## All other tools");
  });
});

describe("an example that lost its session", () => {
  const text = 'No services registered for session "s". The session may have expired';
  const answer = (tool, result) => ({ ...call(), tool, result });
  it("is found only where the server answered with it", () => {
    const lost = answer("server#t", { isError: true, content: [{ type: "text", text }] });
    const calls = [
      lost,
      answer("server#t", { content: [{ type: "text", text }] }),
      answer("server#t", { isError: true, content: [{ type: "text", text: "refused" }] }),
      answer("getItemLogic", { isError: true, content: [{ type: "text", text }] }),
    ];
    expect(withoutSession(calls)).toEqual([lost]);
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
      const form = new globalThis.FormData();
      form.append("name", "n");
      form.append("file", new globalThis.File(["abc"], "a.png", { type: "image/png" }));
      const upload = globalThis.__recordTool("v#vLogic", async () => {
        await globalThis.fetch("https://c.example/", { method: "POST", body: form });
        const body = new Uint8Array(1000);
        await globalThis.fetch("https://c.example/", { method: "PUT", body, redirect: "manual" });
        await globalThis.fetch(
          new globalThis.Request("https://c.example/", { method: "POST", body: '{"c":1}' })
        );
        for (const boundary of ["--x1", "--other2"])
          await globalThis.fetch("https://c.example/", {
            method: "POST",
            headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            body: new TextEncoder().encode(`${boundary} data ${boundary}`),
          });
      });
      await upload({}, {}, {});
      const sent = recorded().find((c) => c.tool === "v#vLogic").requests;
      expect(sent[0].body).toEqual([
        ["name", "n"],
        [
          "file",
          {
            "<file>": "a.png",
            type: "image/png",
            content: expect.stringMatching(/^<3 bytes, sha256 ba7816bf/),
          },
        ],
      ]);
      expect(sent[1]).toMatchObject({
        body: expect.stringMatching(/^<1000 bytes, sha256 /),
        options: { redirect: "manual" },
      });
      // The same body around another separator.
      expect(sent[3]).toEqual(sent[4]);
      expect(sent[3].headers["content-type"]).toContain("boundary=<boundary>");
      expect(sent[2]).toMatchObject({ method: "POST", body: { "<json>": { c: 1 } } });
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
  const dir = mkdtempSync(join(tmpdir(), "compare-behaviour-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A built checkout with one server and one tool, of which `answer` is what it does. */
  function checkout(name, answer) {
    const root = join(dir, name);
    const write = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const git = (...args) =>
      spawnSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@localhost",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: root, encoding: "utf8" }
      );
    const P = "packages/alpha-mcp";
    write(".gitignore", "node_modules\ndist\n");
    write(
      `${P}/src/mcp-server/tools/definitions/read.tool.ts`,
      `export async function readLogic(input: { id: string }) { ${answer} }`
    );
    write(
      `${P}/tests/read.test.ts`,
      `import { expect, it, vi } from "vitest";
       import { readLogic } from "../src/mcp-server/tools/definitions/read.tool.js";
       it("reads", async () => {
         vi.stubGlobal("fetch", async () => new Response("{}"));
         await readLogic({ id: "1" });
         expect(1).toBe(2);
       });`
    );
    write(
      `${P}/tests/setup-fails.test.ts`,
      `import { beforeAll, it } from "vitest";
       beforeAll(() => { throw new Error("readLogic"); });
       it("never runs", () => {});`
    );
    write(`${P}/tests/broken.test.ts`, `import { readLogic } from "./gone.js"; readLogic();`);
    write(
      `${P}/dist/mcp-server/tools/index.js`,
      `export const allTools = [{ name: "alpha_read", logic: async function readLogic() {} }];`
    );
    write(`${P}/dist/package.json`, `{ "type": "module" }`);
    symlinkSync(join(process.cwd(), "node_modules"), join(root, P, "node_modules"));
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x");
    return {
      root,
      sha: git("rev-parse", "HEAD").stdout.trim(),
      status: () => git("status", "-s").stdout,
    };
  }

  it("fails without its arguments, and on something that is not a checkout", () => {
    expect(cli()).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") });
    expect(cli("--from-dir", dir, "--to-dir", dir, "--out", dir).status).toBe(1);
  });

  it("records two checkouts, says what did not run, and refuses other traces and reviews", () => {
    const send = (path) =>
      `await fetch("https://api.example.com/${path}/" + input.id); return { id: input.id };`;
    const [a, b] = [checkout("a", send("v1")), checkout("b", send("v2"))];
    const [out, traces] = [join(dir, "out"), join(dir, "traces")];
    const reviews = join(dir, "reviews.json");
    const args = ["--from-dir", a.root, "--to-dir", b.root, "--out", out, "--traces", traces];
    const first = cli(...args);
    expect(first.stderr).toContain("Wrote");
    const report = JSON.parse(readFileSync(join(out, "behaviour-comparison.json"), "utf8"));
    expect(report.tools).toMatchObject([
      {
        tool: "alpha_read",
        verdict: "changed",
        calls: { compared: 2, differing: 2 },
        effects: { sends_other_content: 2 },
      },
    ]);
    expect(report.notes).toContain(
      "alpha-mcp: it has no wire test kit, so its published examples were not called"
    );
    expect(report.notes).toContain("alpha-mcp: no test ran in tests/broken.test.ts (old-old)");
    expect(report.notes).toContain("alpha-mcp: no test ran in tests/setup-fails.test.ts (old-old)");
    expect([a.status(), b.status()]).toEqual(["", ""]);

    writeFileSync(reviews, JSON.stringify(reviewsOf({}, { from: a.sha, to: a.sha })));
    expect(cli(...args, "--reviews", reviews).stderr).toMatch(/other commits/);
    const kept = join(traces, "alpha-mcp.json");
    const trace = JSON.parse(readFileSync(kept, "utf8"));
    writeFileSync(kept, JSON.stringify({ ...trace, recorder: "older" }));
    expect(cli(...args).stderr).toMatch(/another version of this script/);
    writeFileSync(kept, JSON.stringify({ ...trace, from: b.sha }));
    expect(cli(...args).stderr).toMatch(/other commits/);
  }, 120_000);
});
