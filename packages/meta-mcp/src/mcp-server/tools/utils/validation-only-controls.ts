// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import type { ValidationOnlyControl } from "@cesteral/shared";

/**
 * Meta's `execution_options: ["validate_only"]`, declared on the write tools
 * that pass a free-form payload through to a Graph create or update
 * (cesteral/cesteral-governance-layer owner ruling, 5 Dec 2026).
 *
 * basis: Meta Marketing API v27.0 reference, read 2026-12-05:
 * POST /act_{id}/campaigns, /adsets, /ads and /adcreatives, and POST
 * /{campaign-id}, /{ad-set-id} and /{ad-id} take `execution_options`
 * (`list<enum{validate_only, include_recommendations, …}>`): "validate_only:
 * when this option is specified, the API call will not perform the mutation
 * but will run through the validation rules against values of each field."
 * facebook-business-sdk-codegen 5c1fa8a1 (api_specs/specs/AdAccount.json,
 * Campaign.json, AdSet.json, Ad.json) lists the same parameter on those calls
 * (platform-facts `meta.execution_options_validate_only`).
 *
 * The governance layer refuses a governed call that turns it on; other
 * `execution_options` values pass. Meta's Graph client form-encodes the body
 * (`JSON.stringify` for an array, a string as it is), so the array's JSON text
 * reaches Meta the same way and is matched too (`validationOnlyControlIsOn`).
 */
export const META_VALIDATE_ONLY_NAME = "Meta's validate_only execution option";

function metaValidateOnly(path: string[]): ValidationOnlyControl {
  return { name: META_VALIDATE_ONLY_NAME, path, arrayContains: "validate_only" };
}

/** `meta_create_entity` / `meta_update_entity`: `data` is the Graph body. */
export const META_DATA_VALIDATE_ONLY: ValidationOnlyControl[] = [
  metaValidateOnly(["data", "execution_options"]),
];

/** `meta_bulk_create_entities`: each `items[i]` is one create's Graph body. */
export const META_BULK_CREATE_VALIDATE_ONLY: ValidationOnlyControl[] = [
  metaValidateOnly(["items", "*", "execution_options"]),
];

/** `meta_bulk_update_entities`: each `items[i].data` is one update's Graph body. */
export const META_BULK_UPDATE_VALIDATE_ONLY: ValidationOnlyControl[] = [
  metaValidateOnly(["items", "*", "data", "execution_options"]),
];
