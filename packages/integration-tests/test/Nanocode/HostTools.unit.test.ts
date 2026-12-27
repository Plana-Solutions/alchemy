import { parametersJsonSchema } from "@alchemy.run/ai/Tool";
import { describe, expect, test } from "@alchemy.run/test";
import * as Schema from "effect/Schema";
import { describe as describeTool } from "../../../nanocode/src/internal/hostTools.ts";

describe("Nanocode host tool descriptions", { tags: ["unit", "provider:nanocode"] }, () => {
  test("a shared schema gives each host independent parameters and tool metadata", () => {
    const parameters = Schema.Struct({
      queries: Schema.Array(Schema.Struct({ sort: Schema.Literals(["asc", "desc"]) })),
    });
    const spec = { description: "Search", parameters, success: Schema.String };
    const expected = parametersJsonSchema(spec);

    for (let i = 0; i < 4; i++) {
      const tool = describeTool("search", { ...spec, replay: "safe", content: true });
      expect(tool).toEqual({
        name: "search",
        description: "Search",
        parameters: expected,
        effect: "idempotent",
        content: true,
      });
      const { queries } = tool.parameters.properties as {
        queries: { items: { properties: { sort: { enum: string[] } } } };
      };
      queries.items.properties.sort.enum.push("invalid");
      (tool.parameters.required as string[]).pop();
    }

    expect(describeTool("save", { ...spec, description: "Save" })).toEqual({
      name: "save",
      description: "Save",
      parameters: expected,
      effect: "external",
    });
  });

  test("a nested custom schema can fail, recover and change between calls", () => {
    let minimum = 0;
    const value = Schema.String.check(
      Schema.makeFilter(() => true, {
        toJsonSchema: () => {
          if (minimum === 0) throw new Error("Missing minimum");
          return { minLength: minimum };
        },
      }),
    );
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ queries: Schema.Array(value) }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    expect(read).toThrow("Missing minimum");
    for (minimum of [1, 2, 3, 4]) {
      expect(read()).toEqual(parametersJsonSchema(spec));
    }
    minimum = 0;
    expect(read).toThrow("Missing minimum");
  });
});
