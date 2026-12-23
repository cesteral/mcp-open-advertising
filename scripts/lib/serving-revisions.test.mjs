import { describe, expect, it } from "vitest";
import { assemblePrevious, digestOfRevision } from "./serving-revisions.mjs";

const D = "sha256:" + "a".repeat(64);
const REPO = "europe-west2-docker.pkg.dev/example-project/mcp/dv360-mcp";

const revision = (status = {}) => ({
  status,
  spec: { containers: [{ image: `${REPO}:abc1234`, env: [] }] },
});

const service = (traffic) => ({
  status: { traffic, latestReadyRevisionName: "svc-00001", latestCreatedRevisionName: "svc-00001" },
  spec: { template: { spec: { containers: [{ image: `${REPO}:abc1234` }] } } },
});

describe("assemblePrevious: only one revision at 100% gives a rollback reference", () => {
  it("a single serving entry at 100% records the digest reference", () => {
    const prev = assemblePrevious(service([{ revisionName: "svc-00001", percent: 100 }]), {
      "svc-00001": revision({ imageDigest: D }),
    });
    expect(prev.digestRef).toBe(`${REPO}@${D}`);
  });

  it("a single serving entry at 60% records no reference", () => {
    const prev = assemblePrevious(service([{ revisionName: "svc-00001", percent: 60 }]), {
      "svc-00001": revision({ imageDigest: D }),
    });
    expect(prev.digestRef).toBe("");
    expect(prev.note).toMatch(/split|serving/);
  });
});

describe("digestOfRevision reads the digest from either place Cloud Run reports it", () => {
  it("takes status.imageDigest", () => {
    expect(digestOfRevision(revision({ imageDigest: `${REPO}@${D}` }))).toBe(D);
  });

  it("falls back to status.containerStatuses[].imageDigest", () => {
    expect(
      digestOfRevision(revision({ containerStatuses: [{ imageDigest: `${REPO}@${D}` }] }))
    ).toBe(D);
  });

  it("returns an empty string, never a guess, when neither is present", () => {
    expect(digestOfRevision(revision({}))).toBe("");
  });

  it("the fallback reaches the recorded reference", () => {
    const prev = assemblePrevious(service([{ revisionName: "svc-00001", percent: 100 }]), {
      "svc-00001": revision({ containerStatuses: [{ imageDigest: `${REPO}@${D}` }] }),
    });
    expect(prev.digestRef).toBe(`${REPO}@${D}`);
  });
});
