// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import type { DryRunValidationError } from "../types/dry-run-result.js";
import { writeOutcomeOf } from "../utils/mcp/write-outcome.js";

export interface PayloadTargetCase {
  /** The tool's name, as a string literal: the fleet ratchet reads it from here. */
  tool: string;
  /** The tool's real `*Logic`. */
  logic: (input: any, context: any, sdkContext?: any) => Promise<unknown>;
  /** A valid call whose payload repeats none of its targets. */
  input: Record<string, unknown>;
  /**
   * Payload path (`data.campaign_id`, `items.0.data.id`) to a value that names
   * something else than the call's own arguments. Each is tried on its own.
   */
  conflicts: Record<string, unknown>;
  /** The same kind of path, set to what the arguments already say. */
  repeats?: Record<string, unknown>;
  /** Error codes that mean "names another target". Default: `CONFLICTING_FIELDS`. */
  codes?: string[];
}

export interface PayloadTargetSession {
  sdkContext: any;
  /** Every upstream request recorded so far. */
  requests: readonly unknown[];
}

function withValueAt(input: Record<string, unknown>, path: string, value: unknown) {
  const copy = structuredClone(input);
  const keys = path.split(".");
  const last = keys.pop()!;
  let node: any = copy;
  for (const key of keys) node = node[key];
  node[last] = value;
  return copy;
}

/**
 * A write acts on what its own arguments name, whatever its payload says. For
 * each case: a payload that names another target fails the dry run, and the real
 * call is refused before a confirmation prompt or any upstream request; a
 * payload that repeats the target is accepted.
 *
 * `session` returns the package's wire session (real services, only `fetch`
 * stubbed) of the running test.
 */
export function describePayloadTargets(options: {
  session: () => PayloadTargetSession;
  cases: PayloadTargetCase[];
}): void {
  const context = { requestId: "payload-target" };

  const dryRunErrors = async (c: PayloadTargetCase, input: Record<string, unknown>) => {
    const { sdkContext } = options.session();
    const result = (await c.logic({ ...input, dry_run: true }, context, sdkContext)) as {
      dryRun: { wouldSucceed: boolean; validationErrors: DryRunValidationError[] };
    };
    const codes = c.codes ?? ["CONFLICTING_FIELDS"];
    return {
      wouldSucceed: result.dryRun.wouldSucceed,
      conflicts: result.dryRun.validationErrors.filter((e) => codes.includes(e.code)),
    };
  };

  describe.each(options.cases)("$tool: the payload cannot change the target", (c) => {
    it.each(Object.entries(c.conflicts))("dry run fails on %s = %j", async (path, value) => {
      const { wouldSucceed, conflicts } = await dryRunErrors(c, withValueAt(c.input, path, value));
      expect(wouldSucceed).toBe(false);
      expect(conflicts.map((e) => e.field)).toContain(path);
    });

    it.each(Object.entries(c.conflicts))("real call is refused on %s = %j", async (path, value) => {
      const { sdkContext, requests } = options.session();
      const before = requests.length;
      const error = await c
        .logic({ ...withValueAt(c.input, path, value), dry_run: false }, context, sdkContext)
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(requests.slice(before)).toEqual([]);
      expect(sdkContext.elicitInput).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(path.split(".").pop());
      expect(writeOutcomeOf(error)?.state).toBe("refused");
    });

    it.each(Object.entries(c.repeats ?? {}))("accepts %s = %j", async (path, value) => {
      const { conflicts } = await dryRunErrors(c, withValueAt(c.input, path, value));
      expect(conflicts).toEqual([]);
    });
  });
}
