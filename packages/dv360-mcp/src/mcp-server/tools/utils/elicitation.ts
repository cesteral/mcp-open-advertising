// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { idFormOf, isIdFieldName, McpError, JsonRpcErrorCode } from "@cesteral/shared";
import type { SdkContext } from "@cesteral/shared";
import { DV360_ID_FORMS } from "./id-forms.js";

interface EnsureFieldValueOptions {
  fieldName: string;
  fieldLabel?: string;
  description?: string;
  operation: string;
  entityType?: string;
  sdkContext?: SdkContext;
  currentValue?: string;
}

/**
 * Ensure a required value exists, using MCP elicitation when available.
 *
 * An id given at the prompt is held to the same form as one given in the
 * arguments: the tool factory checked those before this ran, and never sees
 * this one.
 *
 * A call with a verified decision token is not prompted. The approval covers
 * the arguments, so a value asked for now is one nobody approved.
 */
export async function ensureRequiredFieldValue({
  fieldName,
  fieldLabel,
  description,
  operation,
  entityType,
  sdkContext,
  currentValue,
}: EnsureFieldValueOptions): Promise<string> {
  const trimmed = currentValue?.trim();
  if (trimmed) {
    return trimmed;
  }

  if (!sdkContext?.elicitInput) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Missing required ${fieldLabel ?? fieldName} for ${operation}`,
      {
        fieldName,
        entityType,
        operation,
      }
    );
  }

  const title = fieldLabel ?? fieldName;
  if (sdkContext.idempotencyKey !== undefined) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `${title} is missing from the approved call for ${operation}. Request a new approval that includes it.`,
      { reason: "approved_call_incomplete", fieldName, entityType, operation }
    );
  }

  const result = await sdkContext.elicitInput({
    message: `Provide the ${title} to continue ${operation}.`,
    requestedSchema: {
      type: "object",
      properties: {
        [fieldName]: {
          type: "string",
          title,
          description:
            description ?? `Enter the DV360 ${title}${entityType ? ` for the ${entityType}` : ""}.`,
        },
      },
      required: [fieldName],
    },
  });

  if (result.action !== "accept" || !result.content?.[fieldName]) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `Unable to continue ${operation} without ${title}. Response was ${result.action}.`,
      {
        fieldName,
        entityType,
        operation,
        responseAction: result.action,
      }
    );
  }

  const value = String(result.content[fieldName]).trim();
  if (!value) {
    throw new McpError(
      JsonRpcErrorCode.InvalidParams,
      `${title} provided via elicitation is empty for ${operation}.`,
      {
        fieldName,
        entityType,
        operation,
      }
    );
  }

  if (isIdFieldName(fieldName)) {
    const form = idFormOf({ fieldPath: fieldName, name: fieldName }, DV360_ID_FORMS);
    if (!form.matches(value)) {
      throw new McpError(
        JsonRpcErrorCode.InvalidParams,
        `${title} is not a valid id (expected ${form.expected}) for ${operation}.`,
        { reason: "malformed_id", fieldName, entityType, operation }
      );
    }
  }

  return value;
}
