import * as AI from "@alchemy.run/ai";
import { describe, expect, test } from "@alchemy.run/test";
import * as Schema from "effect/Schema";

class Owner extends Schema.Class<Owner>("Owner")({ name: Schema.String }) {}

class Account extends Schema.Class<Account>("Account")(
  {
    id: Schema.String,
    balance: Schema.Number.annotate({ description: "In cents." }),
    nickname: Schema.optional(Schema.String),
    owner: Schema.NullOr(Owner),
  },
  { description: "A bank account." },
) {}

class InsufficientFunds extends Schema.TaggedError<InsufficientFunds>()(
  "InsufficientFunds",
  { balance: Schema.Number.annotate({ description: "What the account holds, in cents." }) },
  { description: "The account holds less than the amount asked for." },
) {}

class AccountFrozen extends Schema.TaggedError<AccountFrozen>()("AccountFrozen", {
  account: Schema.String,
}) {}

const add: AI.DeclaredTool = {
  name: "add",
  description: "Add two integers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Struct({ sum: Schema.Number }),
};

const withdraw: AI.DeclaredTool = {
  name: "withdraw",
  description: "Withdraw money from an account.",
  parameters: Schema.Struct({ account: Schema.String, amount: Schema.Number }),
  success: Account,
  failure: Schema.Union([InsufficientFunds, AccountFrozen]),
};

const bank: AI.DeclaredNamespace = {
  name: "bank",
  description: "The bank's accounts.",
  tools: [
    {
      name: "close-account",
      description: "Close an account.",
      parameters: Schema.Struct({ id: Schema.String }),
      success: Schema.Void,
      failure: AccountFrozen,
    },
  ],
};

describe("AI.renderDeclarations", { tags: ["unit"] }, () => {
  test("the Effect form returns each tool's failures in its Effect, as classes", () => {
    expect(AI.renderDeclarations("effect", { tools: [add, withdraw], namespaces: [bank] })).toBe(
      `declare namespace tools {
  /** A bank account. */
  interface Account {
    readonly id: string;
    /** In cents. */
    readonly balance: number;
    readonly nickname?: string;
    readonly owner: Owner | null;
  }

  /** The account holds less than the amount asked for. */
  class InsufficientFunds extends Data.TaggedError("InsufficientFunds")<{
    /** What the account holds, in cents. */
    readonly balance: number;
  }> {}

  class AccountFrozen extends Data.TaggedError("AccountFrozen")<{
    readonly account: string;
  }> {}

  interface Owner {
    readonly name: string;
  }

  /** Add two integers. */
  function add(args: { a: number; b: number }): Effect<{ sum: number }>;

  /** Withdraw money from an account. */
  function withdraw(args: { account: string; amount: number }): Effect<Account, InsufficientFunds | AccountFrozen>;

  /** The bank's accounts. */
  namespace bank {
    class AccountFrozen extends Data.TaggedError("AccountFrozen")<{
      readonly account: string;
    }> {}

    /** Close an account. */
    function close_account(args: { id: string }): Effect<void, AccountFrozen>;
  }
}`,
    );
  });

  test("the async form returns a Promise and names each failure it throws", () => {
    expect(AI.renderDeclarations("async", { tools: [withdraw], namespaces: [bank] })).toBe(
      `declare namespace tools {
  /** A bank account. */
  interface Account {
    readonly id: string;
    /** In cents. */
    readonly balance: number;
    readonly nickname?: string;
    readonly owner: Owner | null;
  }

  /** The account holds less than the amount asked for. */
  class InsufficientFunds extends Error {
    readonly _tag: "InsufficientFunds";
    /** What the account holds, in cents. */
    readonly balance: number;
  }

  class AccountFrozen extends Error {
    readonly _tag: "AccountFrozen";
    readonly account: string;
  }

  interface Owner {
    readonly name: string;
  }

  /**
   * Withdraw money from an account.
   * @throws {InsufficientFunds}
   * @throws {AccountFrozen}
   */
  function withdraw(args: { account: string; amount: number }): Promise<Account>;

  /** The bank's accounts. */
  namespace bank {
    class AccountFrozen extends Error {
      readonly _tag: "AccountFrozen";
      readonly account: string;
    }

    /**
     * Close an account.
     * @throws {AccountFrozen}
     */
    function close_account(args: { id: string }): Promise<void>;
  }
}`,
    );
  });

  test("two different schemas with one name in a namespace are refused", () => {
    const other = Schema.Struct({ iban: Schema.String }).annotate({ identifier: "Account" });
    expect(() =>
      AI.renderDeclarations("async", {
        tools: [withdraw, { ...add, name: "lookup", success: other }],
      }),
    ).toThrow(/Two different schemas in `tools` are named `Account`/);
  });

  test("a named recursive schema is declared once and refers back to itself", () => {
    interface Where {
      readonly and: ReadonlyArray<Where>;
    }
    const Where: Schema.Codec<Where> = Schema.Struct({
      and: Schema.Array(Schema.suspend(() => Where)),
    }).annotate({ identifier: "Where" });
    const find: AI.DeclaredTool = {
      name: "find",
      description: "Find articles.",
      parameters: Schema.Struct({ where: Where }),
    };
    expect(AI.renderDeclarations("async", { tools: [find] })).toBe(
      `declare namespace tools {
  interface Where {
    readonly and: ReadonlyArray<Where>;
  }

  /** Find articles. */
  function find(args: { where: Where }): Promise<string>;
}`,
    );
  });

  test("an unnamed recursive schema expands two suspensions before `unknown`", () => {
    interface Where {
      readonly title?: string;
      readonly and?: ReadonlyArray<Where>;
    }
    // Each call builds a new schema, so the recursion never meets the same AST twice.
    const Where = (): Schema.Codec<Where> =>
      Schema.Struct({
        title: Schema.optional(Schema.String),
        and: Schema.optional(Schema.Array(Schema.suspend(Where))),
      });
    const find: AI.DeclaredTool = {
      name: "find",
      description: "Find articles.",
      parameters: Schema.Struct({ where: Where() }),
    };
    expect(AI.renderDeclarations("async", { tools: [find] })).toBe(
      `declare namespace tools {
  /** Find articles. */
  function find(args: {
    readonly where: {
      readonly title?: string;
      readonly and?: ReadonlyArray<{
        readonly title?: string;
        readonly and?: ReadonlyArray<{ title?: string; and?: ReadonlyArray<unknown> }>;
      }>;
    };
  }): Promise<string>;
}`,
    );
  });
});

describe("AI.manifestOf", { tags: ["unit"] }, () => {
  test("promoted failures keep scope order within the tool that declares them", () => {
    const detail = Schema.Struct({ first: AccountFrozen, second: InsufficientFunds });
    const denied = Schema.Struct({ _tag: Schema.Literal("Denied") }).annotate({
      identifier: "Access-Denied",
    });
    const manifest = AI.manifestOf({
      tools: [
        { ...add, failure: detail },
        { ...add, name: "check", failure: denied },
        withdraw,
        { ...add, name: "retry", failure: Schema.Union([denied, AccountFrozen, denied]) },
      ],
      namespaces: [bank],
    });
    expect(manifest.classes).toEqual([
      { path: [], name: "Access_Denied", tag: "Denied" },
      { path: [], name: "AccountFrozen", tag: "AccountFrozen" },
      { path: [], name: "InsufficientFunds", tag: "InsufficientFunds" },
      { path: ["bank"], name: "AccountFrozen", tag: "AccountFrozen" },
    ]);
    expect(manifest.tools.map((tool) => tool.failures)).toEqual([
      {},
      { Denied: "Access_Denied" },
      { InsufficientFunds: "InsufficientFunds", AccountFrozen: "AccountFrozen" },
      { Denied: "Access_Denied", AccountFrozen: "AccountFrozen" },
      { AccountFrozen: "AccountFrozen" },
    ]);
  });

  test("equivalent failures share a class and conflicting definitions fail in their namespace", () => {
    const failure = (field: Schema.Top) =>
      Schema.Struct({ value: field }).annotate({ identifier: "Problem" });
    const tools = [
      { ...add, failure: failure(Schema.String) },
      { ...add, name: "retry", failure: failure(Schema.String) },
    ];
    expect(AI.manifestOf({ tools }).classes).toEqual([
      { path: [], name: "Problem", tag: "Problem" },
    ]);
    expect(() =>
      AI.manifestOf({
        namespaces: [
          { name: "my-bank", tools: [...tools, { ...add, failure: failure(Schema.Number) }] },
        ],
      }),
    ).toThrow(/Two different schemas in `tools.my_bank` are named `Problem`/);
  });
});
