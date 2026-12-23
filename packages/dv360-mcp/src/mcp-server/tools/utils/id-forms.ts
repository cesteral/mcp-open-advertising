// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { NUMERIC_ID, idForm } from "@cesteral/shared";
import type { IdForms } from "@cesteral/shared";

// The API documents this id only as one path segment (`assignedTargetingOptions/[^/]+`).
const ASSIGNED_TARGETING_OPTION_ID = idForm(
  /(?!\.{1,2}$)[^\s\p{Cc}/?#%\\]+/u,
  "one id without spaces or the characters / ? # % \\"
);

/** DV360's id forms, for the arguments of a call and for an id given at a prompt. */
export const DV360_ID_FORMS: IdForms = {
  default: NUMERIC_ID,
  fields: { assignedTargetingOptionId: ASSIGNED_TARGETING_OPTION_ID },
};
