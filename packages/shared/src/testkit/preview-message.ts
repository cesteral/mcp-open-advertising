// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, it, expect } from "vitest";
import { PREVIEW_COMPLETE_MESSAGE } from "../utils/mcp/preview-message.js";

/** The parts of a tool definition the preview-message suite reads. */
export interface PreviewMessageSuiteTool {
  name: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  responseFormatter?: (result: never, input?: never) => Array<{ type: string; text?: string }>;
}

export interface PreviewMessageSuiteOptions {
  /** The platform name the package passes to `formatPreviewMessage`. */
  platform: string;
}

const TIMESTAMP = "2026-12-05T00:00:00.000Z";

function shapeOf(schema: unknown): Record<string, unknown> | undefined {
  const s = schema as {
    shape?: Record<string, unknown>;
    _zod?: { def?: { in?: unknown; innerType?: unknown; schema?: unknown } };
  };
  if (!s) return undefined;
  if (s.shape) return s.shape;
  const def = s._zod?.def;
  return shapeOf(def?.in ?? def?.innerType ?? def?.schema);
}

function hasKey(schema: unknown, key: string): boolean {
  const shape = shapeOf(schema);
  return Boolean(shape && key in shape);
}

/**
 * Owner ruling, 5 December 2026: a governed write called with `dry_run: true`
 * answers "Preview complete. No changes were sent.", never "Dry run: …
 * NOT modified", and says what was checked only where the connector can say
 * so accurately.
 *
 * Every tool that accepts `dry_run` is driven through its real response
 * formatter with a failing, symbolic (connector-only) preview. The text must
 * open with the ruling's sentence, carry the verdict and the validation error,
 * and say the platform was NOT asked to validate, since a symbolic preview
 * must never read as the platform's own check. One call per server, from
 * `tests/preview-message.test.ts`.
 */
export function describePreviewMessageSuite(
  tools: readonly PreviewMessageSuiteTool[],
  options: PreviewMessageSuiteOptions
): void {
  const { platform } = options;
  const previewTools = tools.filter((t) => hasKey(t.inputSchema, "dry_run"));

  describe(`${platform} preview message (owner ruling, 5 Dec 2026)`, () => {
    it("at least one tool accepts dry_run, and every one reports a dryRun payload", () => {
      expect(previewTools.length).toBeGreaterThan(0);
      for (const tool of previewTools) {
        expect(hasKey(tool.outputSchema, "dryRun"), `${tool.name} outputSchema.dryRun`).toBe(true);
        expect(typeof tool.responseFormatter, `${tool.name} responseFormatter`).toBe("function");
      }
    });

    for (const tool of previewTools) {
      it(`${tool.name}: a symbolic preview says "${PREVIEW_COMPLETE_MESSAGE}" and that ${platform} did not validate`, () => {
        const result = {
          confirmed: true,
          success: false,
          timestamp: TIMESTAMP,
          uploadedAt: TIMESTAMP,
          attachedAt: TIMESTAMP,
          dispatchedCapability: { operation: "update", canonicalEntityKind: null },
          dryRun: {
            wouldSucceed: false,
            validationErrors: [{ code: "PREVIEW_SUITE_CODE", message: "preview suite error" }],
            validationSource: "symbolic",
            expectedStateSource: "server_symbolic_apply",
            expectedEffectSource: "symbolic",
          },
        };
        const content = tool.responseFormatter!(result as never);
        const text = content.map((c) => c.text ?? "").join("\n");

        expect(text.startsWith(`${PREVIEW_COMPLETE_MESSAGE}\n`)).toBe(true);
        expect(text).toContain(
          `Checked: this connector's own rules only; ${platform} was not asked to validate the request.`
        );
        expect(text).not.toContain(`${platform} validated`);
        expect(text).toContain("[PREVIEW_SUITE_CODE] preview suite error");
        expect(text).toMatch(/\nOutcome: [^\n]+\./);
        expect(text).toContain(`Timestamp: ${TIMESTAMP}`);
        expect(text).not.toMatch(/dry[- ]run/i);
        expect(text).not.toMatch(/NOT (modified|deleted|applied)/);
        expect(text).not.toMatch(/successfully/i);
      });
    }
  });
}
