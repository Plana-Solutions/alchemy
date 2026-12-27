import seconds from "./scenario-seconds.json" with { type: "json" };

// One attempt on Linux, rounded to seconds. Short and unseen cases get the
// same weight so an upstream addition cannot disappear from the selection.
export function balanceScenarios(files: string[], version: string, count: number) {
  if (!Number.isSafeInteger(count) || count < 1 || count > files.length)
    throw new Error("Invalid scenario shard count");
  const times: Record<string, Record<string, number>> = seconds;
  const weight = (file: string) =>
    times[version]?.[file.slice("scenarios/".length, -".e2e.ts".length)] ?? 10;
  const groups = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  for (const file of files.toSorted((a, b) => weight(b) - weight(a))) {
    const group = groups.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    group.files.push(file);
    group.seconds += weight(file);
  }
  for (const group of groups) group.files.sort();
  return groups;
}
