import { describe, expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
// The embedded dispatcher and the Agent's Worker both send what `outbound`
// answers, so its cases cover both. The Worker's own entry needs workerd.
import { declaredBackend, outbound, routed } from "../../../nanocode/src/internal/endpoints.ts";

const messages = (model: string, beta?: string) => ({
  url: new URL("https://api.anthropic.com/v1/messages"),
  headers: new Headers({
    authorization: "Bearer caller",
    "content-length": "1",
    ...(beta ? { "anthropic-beta": beta } : {}),
  }),
  body: JSON.stringify({
    model,
    system: "be brief",
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: "later rule" },
    ],
  }),
});
const json = (body: BodyInit | undefined) =>
  Effect.promise((): Promise<{ messages?: unknown[] } & Record<string, unknown>> =>
    new Response(body).json(),
  );

describe("a model request as its backend takes it", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("Bedrock takes the Messages request on its runtime host with the caller's key", () =>
    Effect.gen(function* () {
      const out = yield* Effect.promise(() =>
        outbound("claude", { type: "bedrock", region: "us-east-1" }, "key", {
          ...messages("claude-sonnet-4-6"),
          url: new URL("https://api.anthropic.com/v1/messages/count_tokens?beta=true"),
        }),
      );
      expect(out?.url.href).toBe(
        "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages/count_tokens?beta=true",
      );
      expect(out?.headers.get("x-api-key")).toBe("key");
      expect(out?.headers.has("authorization")).toBe(false);
      // Bedrock refuses the SDK's session metadata.
      const sent = yield* Effect.promise(() =>
        outbound("claude", { type: "bedrock", region: "us-east-1" }, "key", {
          ...messages("claude-sonnet-5-5"),
          body: JSON.stringify({ model: "m", metadata: { user_id: "{}" }, messages: [] }),
        }),
      );
      expect(yield* json(sent?.body)).toEqual({ model: "m", messages: [] });
    }),
  );

  test.effect("Azure names the deployment, sends its own key and drops the stale length", () =>
    Effect.gen(function* () {
      const out = yield* Effect.promise(() =>
        outbound(
          "codex",
          { type: "azure", host: "acme.openai.azure.com", deployment: "chat" },
          "k",
          {
            url: new URL("https://api.openai.com/v1/responses"),
            headers: new Headers({ authorization: "Bearer caller", "content-length": "1" }),
            body: JSON.stringify({ model: "gpt-6.1-sol", stream: true }),
          },
        ),
      );
      expect(out?.url.href).toBe("https://acme.openai.azure.com/openai/v1/responses");
      expect(out?.headers.get("api-key")).toBe("k");
      expect(out?.headers.has("authorization")).toBe(false);
      expect(out?.headers.has("content-length")).toBe(false);
      expect(yield* json(out?.body)).toEqual({ model: "chat", stream: true });
    }),
  );

  test.effect("a request for another host or path does not leave", () =>
    Effect.gen(function* () {
      for (const url of ["https://api.anthropic.com/v1/files", "https://example.com/v1/messages"])
        expect(
          yield* Effect.promise(() =>
            outbound("claude", { type: "direct" }, "key", {
              ...messages("claude-sonnet-4-6"),
              url: new URL(url),
            }),
          ),
        ).toBeUndefined();
    }),
  );

  test.effect("an older Claude model gets conversation system messages folded into system", () =>
    Effect.gen(function* () {
      const beta = "mid-conversation-system-2026-01-01,other-beta";
      // The Worker names no model: the request's own decides.
      for (const model of ["claude-3-5-sonnet", undefined]) {
        const out = yield* Effect.promise(() =>
          outbound("claude", { type: "bedrock", region: "us-east-1" }, "key", {
            ...messages("claude-3-5-sonnet", beta),
            model,
          }),
        );
        expect(out?.headers.get("anthropic-beta")).toBe("other-beta");
        expect(out?.headers.has("content-length")).toBe(false);
        expect(yield* json(out?.body)).toEqual({
          model: "claude-3-5-sonnet",
          system: [
            { type: "text", text: "be brief" },
            { type: "text", text: "later rule" },
          ],
          messages: [{ role: "user", content: "hi" }],
        });
      }
      const current = yield* Effect.promise(() =>
        outbound("claude", { type: "direct" }, "key", messages("claude-opus-5-5", beta)),
      );
      expect(current?.headers.get("anthropic-beta")).toBe(beta);
      expect((yield* json(current?.body)).messages).toHaveLength(2);
    }),
  );

  test("direct Claude folds a UTF-8 byte view and keeps its metadata", async () => {
    const model = "claude-sonnet-4-6";
    const metadata = { user_id: "session" };
    const user = { role: "user", content: "こんにちは" };
    const rule = { role: "system", content: "later 🌲" };
    const body = JSON.stringify({ model, metadata, messages: [user, rule] });
    const bytes = new TextEncoder().encode(`!${body}!`).subarray(1, -1);
    const pending = outbound("claude", { type: "direct" }, "key", {
      ...messages(model, "tools,mid-conversation-system-2026-04-07"),
      body: bytes,
    });
    bytes.fill(0); // Fetch takes a snapshot before the caller can reuse the buffer.
    const out = await pending;
    expect(out?.headers.get("anthropic-beta")).toBe("tools");
    expect(out?.headers.has("content-length")).toBe(false);
    expect(await new Response(out?.body).text()).toBe(
      JSON.stringify({
        model,
        metadata,
        messages: [user],
        system: [{ type: "text", text: rule.content }],
      }),
    );
  });

  test("Bedrock folds the beta by model and drops metadata only for Messages", async () => {
    const beta = "mid-conversation-system-2026-04-07";
    const model = "claude-opus-5-5";
    const user = { role: "user", content: "hi" };
    const rule = { type: "text", text: "later rule" };
    const conversation = [user, { role: "system", content: [rule] }];
    const metadata = { user_id: "{}" };
    const request = {
      ...messages(model, beta),
      body: JSON.stringify({ model, metadata, messages: conversation }, null, 2),
    };
    const current = await outbound("claude", { type: "bedrock", region: "us-east-1" }, "key", {
      ...request,
      body: new Response(request.body).body,
    });
    expect(current?.headers.get("anthropic-beta")).toBe(beta);
    expect(current?.headers.has("content-length")).toBe(false);
    expect(await new Response(current?.body).text()).toBe(
      JSON.stringify({ model, messages: conversation }),
    );

    // The embedded dispatcher's explicit model wins over the model in the body.
    const legacy = { ...request, model: "claude-sonnet-4-6" };
    const sent = await routed("claude", "bedrock", legacy);
    expect(sent?.headers).toEqual({});
    expect(await new Response(sent?.body).text()).toBe(
      JSON.stringify({ model, messages: [user], system: [rule] }),
    );
    const count = await routed("claude", "bedrock", {
      ...legacy,
      url: new URL("https://api.anthropic.com/v1/messages/count_tokens"),
    });
    expect(count?.headers).toEqual({});
    expect(await new Response(count?.body).text()).toBe(
      JSON.stringify({ model, metadata, messages: [user], system: [rule] }),
    );
  });

  test("Claude rejects invalid beta bodies even for a known modern model", async () => {
    const model = "claude-opus-5-5";
    const request = {
      ...messages(model, "mid-conversation-system-2026-04-07"),
      model,
    };
    const malformed = '{"messages":[';
    for (const body of [malformed, new TextEncoder().encode(malformed)]) {
      const error = await new Response(body).json().catch((cause: unknown) => cause);
      if (!(error instanceof SyntaxError)) throw error;
      const expected = { name: error.name, message: error.message };
      await expect(routed("claude", "bedrock", { ...request, body })).rejects.toMatchObject(
        expected,
      );
      await expect(
        outbound("claude", { type: "direct" }, "key", { ...request, body }),
      ).rejects.toMatchObject(expected);
    }
    for (const body of ["null", "1e309"])
      await expect(routed("claude", "bedrock", { ...request, body })).rejects.toBeInstanceOf(
        TypeError,
      );
  });

  test.effect("a binding takes the same request with its operation and without a credential", () =>
    Effect.gen(function* () {
      const beta = "tools-2024, mid-conversation-system-2026-04-07";
      const out = yield* Effect.promise(() =>
        routed("claude", "bedrock", {
          ...messages("claude-3-5-sonnet", beta),
          url: new URL("https://api.anthropic.com/v1/messages/count_tokens"),
        }),
      );
      expect(out?.path).toBe("messages/count_tokens");
      // The credential and the stale length are gone; the folding `outbound` does ran here too.
      expect(out?.headers).toEqual({ "anthropic-beta": "tools-2024" });
      expect((yield* json(out?.body)).messages).toEqual([{ role: "user", content: "hi" }]);

      const responses = {
        url: new URL("https://api.openai.com/v1/responses/compact"),
        headers: new Headers({ "api-key": "caller" }),
        body: JSON.stringify({ model: "gpt-6.1-sol" }),
      };
      const compact = yield* Effect.promise(() => routed("codex", "azure", responses));
      expect(compact?.path).toBe("responses/compact");
      expect(compact?.headers).toEqual({});
      // Azure's binding names the deployment: the body leaves here as the SDK wrote it.
      expect(yield* json(compact?.body)).toEqual({ model: "gpt-6.1-sol" });

      // Another wire, another host or no body is not this backend's request.
      for (const refused of <Promise<unknown>[]>[
        routed("claude", "azure", responses),
        routed("codex", "bedrock", responses),
        routed("codex", "azure", {
          ...responses,
          url: new URL("https://example.com/v1/responses"),
        }),
        routed("codex", "azure", { ...responses, body: undefined }),
      ])
        expect(yield* Effect.promise(() => refused)).toBeUndefined();
    }),
  );

  test("a declared backend with a missing name refuses and never falls back", () => {
    expect(() => declaredBackend({ type: "azure" }, { AZURE_OPENAI_SUBDOMAIN: "acme" })).toThrow(
      "Azure OpenAI requires a deployment name",
    );
    expect(() =>
      declaredBackend(
        { type: "azure" },
        { AZURE_OPENAI_DEPLOYMENT: " ", AZURE_OPENAI_SUBDOMAIN: "a" },
      ),
    ).toThrow("Azure OpenAI requires a deployment name");
    expect(() => declaredBackend({ type: "azure" }, { AZURE_OPENAI_DEPLOYMENT: "chat" })).toThrow(
      "Azure OpenAI requires an account with a custom subdomain",
    );
    expect(() => declaredBackend({ type: "bedrock" }, {})).toThrow("Invalid Bedrock region");
    expect(
      declaredBackend(
        { type: "azure" },
        { AZURE_OPENAI_DEPLOYMENT: "chat", AZURE_OPENAI_SUBDOMAIN: "Acme" },
      ),
    ).toEqual({
      type: "azure",
      host: "acme.openai.azure.com",
      deployment: "chat",
    });
    expect(declaredBackend({ type: "direct" }, { AZURE_OPENAI_DEPLOYMENT: "chat" })).toEqual({
      type: "direct",
    });
  });
});
