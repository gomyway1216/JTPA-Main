import { describe, expect, it } from "vitest";

import {
  filterStoragePathsUnder,
  isProjectAsset,
  isStoragePathUnder,
  projectAssetPathSet,
  validProjectAssets,
} from "@/lib/assets";
import type { ProjectAsset } from "@/lib/types";

describe("asset helpers", () => {
  it("accepts only assets with both path and url", () => {
    expect(
      isProjectAsset({ path: "events/a.png", url: "https://x/a.png" }),
    ).toBe(true);
    expect(isProjectAsset({ path: "events/a.png" })).toBe(false);
    expect(isProjectAsset({ url: "https://x/a.png" })).toBe(false);
    expect(isProjectAsset(undefined)).toBe(false);
  });

  it("filters malformed asset arrays", () => {
    const valid = { path: "events/a.png", url: "https://x/a.png" };
    const malformed = [
      valid,
      { path: "events/missing-url.png" },
      { url: "https://x/missing-path.png" },
    ] as ProjectAsset[];

    expect(validProjectAssets(malformed)).toEqual([valid]);
  });

  it("collects existing paths for saved asset tracking", () => {
    expect(
      projectAssetPathSet([
        { path: "events/a.png", url: "https://x/a.png" },
        { path: "events/path-only.png" },
        undefined,
      ]),
    ).toEqual(new Set(["events/a.png", "events/path-only.png"]));
  });
});

describe("isStoragePathUnder", () => {
  it("accepts paths strictly inside the prefix", () => {
    expect(isStoragePathUnder("projects/u1/a.png", "projects/u1/")).toBe(true);
    expect(isStoragePathUnder("projects/u1/sub/a.png", "projects/u1/")).toBe(true);
  });

  it("rejects other folders, traversal and malformed values", () => {
    expect(isStoragePathUnder("projects/u2/a.png", "projects/u1/")).toBe(false);
    expect(isStoragePathUnder("projects/u10/a.png", "projects/u1")).toBe(false);
    expect(isStoragePathUnder("projects/u1/", "projects/u1/")).toBe(false);
    expect(isStoragePathUnder("projects/u1/../u2/a.png", "projects/u1/")).toBe(false);
    expect(isStoragePathUnder("projects/u1//a.png", "projects/u1/")).toBe(false);
    expect(isStoragePathUnder("projects/u1/a\\b.png", "projects/u1/")).toBe(false);
    expect(isStoragePathUnder(undefined, "projects/u1/")).toBe(false);
    expect(isStoragePathUnder(42, "projects/u1/")).toBe(false);
  });

  it("filterStoragePathsUnder keeps only allowed paths", () => {
    expect(
      filterStoragePathsUnder(
        ["posts/u1/a.png", "events/e/b.png", "posts/admin/c.png", null],
        ["posts/u1/", "posts/admin/"],
      ),
    ).toEqual(["posts/u1/a.png", "posts/admin/c.png"]);
  });
});
