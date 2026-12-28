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

  test("catalogs sharing a schema get independent examples and observe source changes", () => {
    const example = { items: ["first"] };
    const parameters = Schema.Struct({
      query: Schema.Struct({ items: Schema.Array(Schema.String) }).annotate({
        examples: [example],
      }),
    });
    const read = (name: string) => {
      const { properties } = describeTool(name, {
        parameters,
        description: name,
        success: Schema.String,
      }).parameters;
      const { query } = properties as { query: { examples: { items: string[] }[] } };
      return query.examples[0].items;
    };
    const first = read("search");
    const second = read("save");
    first.push("local");
    expect(example.items).toEqual(["first"]);
    expect(second).toEqual(["first"]);
    example.items.push("second");
    expect(read("list")).toEqual(["first", "second"]);
    expect(second).toEqual(["first"]);
  });

  test("nested example arrays preserve shared entries only within one result", () => {
    const entry = { value: -0 };
    const rows = Schema.Array(Schema.Struct({ value: Schema.Number })).annotate({
      examples: [[entry, entry]],
    });
    const spec = {
      description: "Save",
      parameters: Schema.Struct({ rows }),
      success: Schema.String,
    };
    const read = () => {
      const { properties } = describeTool("save", spec).parameters;
      const { rows } = properties as { rows: { examples: { value: number }[][] } };
      return rows.examples[0];
    };
    const first = read();
    expect(first[0]).toBe(first[1]);
    first[0].value = 1;
    expect(Object.is(entry.value, -0)).toBe(true);
    expect(Object.is(read()[0].value, -0)).toBe(true);
  });

  test("a bypassed flat schema still observes changing and throwing metadata", () => {
    const query = Schema.String.annotate({ description: "x".repeat(3000) });
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ query }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    for (let i = 0; i < 3; i++) expect(read()).toEqual(parametersJsonSchema(spec));

    let description = "";
    Object.defineProperty(query.ast.annotations!, "description", {
      get() {
        if (!description) throw new Error("Missing description");
        return description;
      },
    });
    expect(read).toThrow("Missing description");
    description = "Updated";
    expect(read()).toEqual(parametersJsonSchema(spec));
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

  test("a warm schema reflects changes to field metadata and the parameter AST", () => {
    const query = Schema.String.annotate({ description: "First" });
    const parameters = Schema.Struct({ query });
    const spec = { description: "Search", parameters, success: Schema.String };
    const check = () => {
      expect(describeTool("search", spec).parameters).toEqual(parametersJsonSchema(spec));
    };
    check();
    check();
    Object.assign(query.ast.annotations!, { description: "Second" });
    check();
    let description = "Third";
    Object.defineProperty(query.ast.annotations!, "description", { get: () => description });
    check();
    description = "Fourth";
    check();
    Object.assign(parameters, { ast: Schema.Struct({ limit: Schema.Int }).ast });
    check();
  });

  test("accessors select the current schema even if a previous selection was cached", () => {
    const text = Schema.Struct({ query: Schema.String });
    const limit = Schema.Struct({ limit: Schema.Int });
    const parameters = Schema.Struct({ query: Schema.String });
    const spec = { description: "Search", parameters, success: Schema.String };
    describeTool("search", spec);
    describeTool("search", spec);
    let current: Schema.Top = text;
    Object.defineProperty(parameters, "ast", { get: () => current.ast });
    for (current of [limit, text]) {
      expect(describeTool("search", spec).parameters).toEqual(parametersJsonSchema(spec));
    }
    Object.defineProperty(spec, "parameters", { get: () => current });
    for (current of [limit, text]) {
      expect(describeTool("search", spec).parameters).toEqual(parametersJsonSchema(spec));
    }
  });

  test("a warm schema leaves reads of accessor-backed fields to Effect", () => {
    const parameters = Schema.Struct({ query: Schema.String });
    const spec = { description: "Search", parameters, success: Schema.String };
    const read = () => describeTool("search", spec).parameters;
    for (let i = 0; i < 3; i++) read();

    const fields = parameters.ast.propertySignatures;
    const first = fields[0];
    const next = Schema.Struct({ query: Schema.Boolean }).ast.propertySignatures[0];
    let reads = 0;
    Object.defineProperty(fields, 0, { get: () => (reads++ === 0 ? first : next) });
    const expected = parametersJsonSchema(spec);
    const expectedReads = reads;
    reads = 0;
    expect(read()).toEqual(expected);
    expect(reads).toBe(expectedReads);
  });

  test("a warm snapshot cannot hide a nested encoding error", () => {
    const query = Schema.String.annotate({ description: "Query" });
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ rows: Schema.Array(Schema.Struct({ query })) }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    const initial = read();
    for (let i = 0; i < 2; i++) expect(read()).toEqual(initial);
    let reads = 0;
    Object.defineProperty(query.ast, "encoding", {
      get() {
        if (++reads === 2) throw new Error("Missing encoding");
        return undefined;
      },
    });
    expect(read).toThrow("Missing encoding");
    expect(read()).toEqual(initial);
  });

  test("admission leaves changing union options to Effect", () => {
    const query = Schema.Union([Schema.String, Schema.Boolean]);
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ query }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    const initial = read();
    let reads = 0;
    Object.defineProperty(query.ast, "options", {
      get: () => (++reads === 1 ? undefined : { mode: "oneOf" }),
    });
    expect(read()).toEqual(initial);
    expect(read()).toEqual(parametersJsonSchema(spec));
    Object.defineProperty(query.ast, "options", { value: undefined });
    expect(read()).toEqual(initial);
  });

  test("a changing field tag cannot leave a stale snapshot", () => {
    const query = Schema.String.annotate({ description: "Query" });
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ query }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    const initial = read();
    let reads = 0;
    Object.defineProperty(query.ast, "_tag", {
      get: () => (++reads === 1 ? "String" : "Boolean"),
    });
    const expected = parametersJsonSchema(spec);
    reads = 0;
    expect(read()).toEqual(expected);
    Object.defineProperty(query.ast, "_tag", { value: "String" });
    expect(read()).toEqual(initial);
  });

  test("inherited field metadata stays live after repeated bindings", () => {
    const query = Schema.String.annotate({ description: "Query" });
    const parameters = Schema.Struct({ query, limit: Schema.optionalKey(Schema.Int) });
    const spec = { description: "Search", parameters, success: Schema.String };
    const read = () => describeTool("search", spec).parameters;
    for (let i = 0; i < 3; i++) expect(read()).toEqual(parametersJsonSchema(spec));

    let title = "First";
    Object.setPrototypeOf(query.ast.annotations!, {
      get title() {
        return title;
      },
    });
    for (title of ["First", "Second", "Third"]) {
      expect(read()).toEqual(parametersJsonSchema(spec));
    }
  });

  test("admission leaves nested optional metadata reads to Effect", () => {
    const query = Schema.optionalKey(Schema.Struct({ items: Schema.Array(Schema.String) }));
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ query }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    const initial = read();
    const example = { items: ["original"] };
    let reads = 0;
    Object.defineProperty(query.ast.context!, "annotations", {
      get: () => (++reads === 1 ? undefined : { examples: [example] }),
    });
    expect(read()).toEqual(initial);
    expect(reads).toBe(1);
    const properties = read().properties as {
      query: { allOf: { examples: (typeof example)[] }[] };
    };
    properties.query.allOf[0].examples[0].items.push("local");
    expect(example.items).toEqual(["original"]);
    expect(read()).toEqual(parametersJsonSchema(spec));
  });

  test("a warm array leaves unused item context accessors untouched", () => {
    const row = Schema.Struct({ query: Schema.String });
    const spec = {
      description: "Search",
      parameters: Schema.Struct({ rows: Schema.Array(row) }),
      success: Schema.String,
    };
    const read = () => describeTool("search", spec).parameters;
    for (let i = 0; i < 3; i++) read();
    Object.defineProperty(row.ast, "context", {
      get() {
        throw new Error("Unused context");
      },
    });
    expect(read()).toEqual(parametersJsonSchema(spec));
  });

  test("optional fields follow their original schema when its metadata changes", () => {
    const query = Schema.String.annotate({ description: "First" });
    const parameters = Schema.Struct({
      filters: Schema.Array(Schema.Struct({ query: Schema.optionalKey(query) })),
    });
    const spec = { description: "Search", parameters, success: Schema.String };
    const check = () => {
      expect(describeTool("search", spec).parameters).toEqual(parametersJsonSchema(spec));
    };
    for (let i = 0; i < 3; i++) check();
    Object.assign(query.ast, { annotations: { description: "Second" } });
    check();
    Object.defineProperty(query.ast, "annotations", { get: () => ({ description: "Third" }) });
    check();
  });

  test("adding a check to the source of an optional field invalidates a warm snapshot", () => {
    const query = Schema.String.annotate({ description: "Query" });
    const parameters = Schema.Struct({ query: Schema.optionalKey(query) });
    const spec = { description: "Search", parameters, success: Schema.String };
    for (let i = 0; i < 3; i++) describeTool("search", spec);
    Object.assign(query.ast, { checks: Schema.String.check(Schema.isMinLength(2)).ast.checks });
    expect(describeTool("search", spec).parameters).toEqual(parametersJsonSchema(spec));
  });

  test("an optional field follows changes to the original literal behind its copied AST", () => {
    const sort = Schema.Literal("asc");
    const parameters = Schema.Struct({ sort: Schema.optionalKey(sort) });
    const spec = { description: "Search", parameters, success: Schema.String };
    for (let i = 0; i < 3; i++) describeTool("search", spec);
    Object.assign(sort.ast, { literal: "desc" });
    expect(describeTool("list", spec).parameters).toEqual(parametersJsonSchema(spec));
  });

  test("a negative zero literal survives repeated bindings", () => {
    const parameters = Schema.Struct({ value: Schema.Literal(-0) });
    const spec = { description: "Sign", parameters, success: Schema.String };
    for (let i = 0; i < 4; i++) {
      const { properties } = describeTool("sign", spec).parameters;
      const { value } = properties as { value: { enum: number[] } };
      expect(Object.is(value.enum[0], -0)).toBe(true);
    }
  });
});
