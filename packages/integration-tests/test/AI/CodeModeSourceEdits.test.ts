import { programBody } from "@alchemy.run/ai/CodeMode";
import { describe, expect, it } from "@alchemy.run/test";

describe("Code Mode source edits", { tags: ["unit"] }, () => {
  it("inserts the default assignment before a replacement at the same offset", () => {
    const source = [
      "import {",
      "  a,",
      '} from "a";export default function f() { return a; }export * from "other";',
      "// end",
    ].join("\n");

    expect(programBody(source)).toEqual({
      module: true,
      body: [
        'const { a } = __alchemyImport("a");',
        "",
        '               function f() { return a; } __alchemyOut = f;__alchemyImport("other");',
        "// end",
        "var __alchemyOut; return __alchemyOut;",
      ].join("\n"),
    });
  });

  it("keeps the inserted semicolon before an adjacent exported declaration", () => {
    expect(programBody("export default class {}export const a = 1;")).toEqual({
      module: true,
      body: "__alchemyOut = class {};       const a = 1;\nvar __alchemyOut; return __alchemyOut;",
    });
  });
});
