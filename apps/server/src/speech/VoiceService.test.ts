import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceService from "./VoiceService.ts";

const claude = (base: string, token: string) => ({
  driver: ProviderDriverKind.make("claudeAgent"),
  environment: [
    { name: "ANTHROPIC_BASE_URL", value: base, sensitive: false },
    { name: "ANTHROPIC_AUTH_TOKEN", value: token, sensitive: true },
  ],
});

const layer = VoiceService.layer.pipe(
  Layer.provide(SecretResolverLayer.layer),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provide(NodeServices.layer),
  Layer.provide(
    ServerSettings.ServerSettingsService.layerTest({
      cloudSpeechCredentials: { openai: "", xai: "", openrouter: "", gemini: "gemini-key" },
      providerInstances: {
        [ProviderInstanceId.make("claude-work")]: claude("https://api.example.com", "remote"),
        [ProviderInstanceId.make("claude-pool")]: claude("http://127.0.0.1:8317", "pool-key"),
      },
    }),
  ),
  Layer.provide(FetchHttpClient.layer),
);

it.effect("scripts a reply with the host's Gemini key and the key of its local Claude pool", () =>
  Effect.gen(function* () {
    const service = yield* VoiceService.VoiceService;
    const voice = vi.fn<typeof fetch>(async () => Response.json({ parts: ["Hi."], usage: [] }));
    const parts = yield* service
      .script("**Hi.**")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, voice));
    expect(parts).toEqual(["Hi."]);
    const [url, init] = voice.mock.calls[0]!;
    // Loopback on the VPS, the VPS's tailnet port anywhere else.
    expect(String(url)).toBe(
      NodeOS.hostname() === "vps"
        ? "http://127.0.0.1:8750/script"
        : "https://vps.tailcf3a8a.ts.net:8751/script",
    );
    const headers = new Headers(init?.headers);
    expect(headers.get("x-goog-api-key")).toBe("gemini-key");
    expect(headers.get("x-pool-key")).toBe("pool-key");
    expect(JSON.parse(yield* Effect.promise(() => new Response(init?.body).text()))).toEqual({
      markdown: "**Hi.**",
      about: "a reply from the user's coding agent",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("changes the shared settings and answers with the voices on offer", () =>
  Effect.gen(function* () {
    const service = yield* VoiceService.VoiceService;
    const voice = vi.fn<typeof fetch>(async (input, init) =>
      new URL(String(input)).pathname === "/voices"
        ? Response.json({
            voices: [
              { id: "charon", name: "Charon", accent: "american", gender: "male", detail: "low" },
            ],
            voice: "charon",
          })
        : init?.method === "PATCH"
          ? Response.json({ voice: "charon", dictionary: [{ term: "Shin", hint: "assistant" }] })
          : Response.json({ error: "No.", reason: "bad-request" }, { status: 400 }),
    );
    const saved = yield* service
      .updateSettings({ voice: "charon" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, voice));
    expect(saved).toEqual({
      voice: "charon",
      dictionary: [{ term: "Shin", hint: "assistant" }],
      voices: [{ id: "charon", name: "Charon", accent: "american", gender: "male", detail: "low" }],
    });
    expect(yield* Effect.promise(() => new Response(voice.mock.calls[0]?.[1]?.body).text())).toBe(
      '{"voice":"charon"}',
    );
    const refused = yield* service.voice.pipe(
      Effect.provideService(FetchHttpClient.Fetch, voice),
      Effect.flip,
    );
    expect(refused).toMatchObject({ reason: "bad-request", message: "No." });
  }).pipe(Effect.provide(layer)),
);
