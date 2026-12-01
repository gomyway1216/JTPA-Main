import type { ProjectAsset } from "@/lib/types";

export function isProjectAsset(
  asset: Partial<ProjectAsset> | null | undefined,
): asset is ProjectAsset {
  return Boolean(asset?.path && asset.url);
}

export function validProjectAssets(
  assets: ProjectAsset[] | null | undefined,
): ProjectAsset[] {
  return (assets ?? []).filter(isProjectAsset);
}

export function projectAssetPathSet(
  assets: Array<Partial<ProjectAsset> | null | undefined>,
): Set<string> {
  return new Set(
    assets
      .map((asset) => asset?.path)
      .filter((path): path is string => Boolean(path)),
  );
}

// True when `path` is a Storage object path strictly inside `prefix`
// (which must end with "/"). Rejects traversal (`..`), backslashes and
// empty segments so a value read from a client-supplied payload or a
// Firestore doc cannot point outside the expected folder.
export function isStoragePathUnder(path: unknown, prefix: string): boolean {
  if (typeof path !== "string" || !prefix.endsWith("/")) return false;
  if (!path.startsWith(prefix)) return false;
  const rest = path.slice(prefix.length);
  if (rest.length === 0 || rest.includes("\\")) return false;
  return rest.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

// Storage paths a server action may delete on behalf of a record: only
// objects inside one of `allowedPrefixes`. Anything else is dropped.
export function filterStoragePathsUnder(
  paths: readonly unknown[],
  allowedPrefixes: readonly string[],
): string[] {
  return paths.filter((p): p is string =>
    allowedPrefixes.some((prefix) => isStoragePathUnder(p, prefix)),
  );
}
