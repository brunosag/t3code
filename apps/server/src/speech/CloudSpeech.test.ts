import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as VoiceService from "./VoiceService.ts";

// The service's address off the VPS is its tailnet port; tests name the loopback one.
process.env.T3CODE_VOICE_URL = "http://127.0.0.1:8750";

/** The voice service beside the server, with an empty shared dictionary; the rest goes `upstream`. */
const withVoiceService =
  (upstream: typeof fetch): typeof fetch =>
  async (input, init) =>
    String(input).startsWith("http://127.0.0.1:8750/")
      ? Response.json({ voice: "iapetus", dictionary: [] })
      : upstream(input, init);

it.effect.each(["openai", "xai"] as const)("sends only to %s using its own saved key", (provider) =>
  Effect.gen(function* () {
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/key",
    };
    let resolved: string | undefined;
    let cached: string | undefined;
    const read = vi.fn(() => Effect.sync(() => [(cached ??= resolved)]));
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(VoiceService.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                read,
                label: () => Effect.succeed("Work"),
                invalidate: () =>
                  Effect.sync(() => {
                    cached = undefined;
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    // A full dictionary plus a hint still stays within xAI's 100-term limit.
    const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
    const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
      service
        .transcribe(provider, pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          speechCustomWords: ["T3 Code", ...words].map((term) => ({ term, aliases: [] })),
          speechHints: ["Server"],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, withVoiceService(upstream)));
    yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
    expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
    yield* service.setKey(provider, Redacted.make("chosen"));
    expect(yield* service.configured()).toEqual({
      openai: true,
      xai: true,
      openrouter: false,
      neon: false,
    });
    yield* Effect.flip(transcribe(new Uint8Array(3)));
    // Only Gemini takes Ogg: T3 One decodes it to samples for the others.
    expect(
      yield* Effect.flip(
        service
          .transcribe(
            provider,
            new TextEncoder().encode("OggS"),
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            undefined,
            "ogg",
          )
          .pipe(Effect.provideService(FetchHttpClient.Fetch, withVoiceService(upstream))),
      ),
    ).toMatchObject({ _tag: "SpeechInvalidAudioError" });
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* transcribe()).toBe("hello");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      {
        openai: "https://api.openai.com/v1/audio/transcriptions",
        xai: "https://api.x.ai/v1/stt",
      }[provider],
    );
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer chosen");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(
      provider === "openai" ? "gpt-transcribe" : "grok-voice-transcribe-2.0",
    );
    expect(form.getAll(provider === "openai" ? "keywords[]" : "keyterm")).toEqual([
      "Server",
      "T3 Code",
      ...words.slice(0, 98),
    ]);
    expect(form.get(provider === "openai" ? "languages[]" : "language")).toBe("en");
    expect([...form.keys()].at(-1)).toBe("file");
    const wav = new DataView(yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()));
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getInt16(46, true)).toBe(16384);
    upstream.mockResolvedValueOnce(new Response("sensitive upstream diagnostic", { status: 401 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
    yield* service.setKey(provider, null);
    expect((yield* service.configured())[provider]).toBe(false);
    yield* Effect.flip(transcribe());
    expect(upstream).toHaveBeenCalledTimes(2);
    yield* service.setKey(provider, reference);
    expect((yield* service.configured())[provider]).toBe(true);
    expect(read).not.toHaveBeenCalled();
    resolved = "resolved-fixture";
    expect(yield* transcribe()).toBe("hello");
    expect(read).toHaveBeenCalledWith([reference]);
    expect(new Headers(upstream.mock.calls[2]?.[1]?.headers).get("authorization")).toBe(
      "Bearer resolved-fixture",
    );
    resolved = undefined;
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider,
      reason: "unreadable-key",
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  }),
);

it.effect("uploads to OpenRouter only for a listed exact model, as zero-retention JSON WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "acme/transcribe-1" }, { id: "acme/transcribe-2" }] })
        : Response.json({ text: "hello" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(VoiceService.layer),
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    const uploads = () =>
      upstream.mock.calls.filter(([url]) => String(url).endsWith("/audio/transcriptions"));
    const transcribe = (model: string | undefined) =>
      service
        .transcribe(
          "openrouter",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, withVoiceService(upstream)));
    yield* service.setKey("openrouter", Redacted.make("router-key"));
    expect(yield* Effect.flip(transcribe(undefined))).toMatchObject({ provider: "openrouter" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* Effect.flip(transcribe("acme/transcribe-2"))).toMatchObject({
      reason: "unavailable",
    });
    expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
      provider: "openrouter",
    });
    expect(uploads()).toEqual([]);
    expect(yield* transcribe("acme/transcribe-2")).toBe("hello");
    const [[url, init]] = uploads() as [[URL, RequestInit]];
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("zdr")).toBe("true");
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer router-key");
    expect(headers.get("content-type")).toContain("application/json");
    const body = JSON.parse(yield* Effect.promise(() => new Response(init.body).text())) as {
      model: string;
      models?: unknown;
      provider: { zdr: boolean };
      input_audio: { format: string; data: string };
    };
    expect(body).toMatchObject({
      model: "acme/transcribe-2",
      provider: { zdr: true },
      input_audio: { format: "wav" },
    });
    expect(body.models).toBeUndefined();
    const wav = Buffer.from(body.input_audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);
  }),
);

it.effect("transcribes with Gemini 4 Helium via the voice service, with the read aloud key", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({ text: " Hello, T3 Code. ", model: "gemini-4-helium", usage: [] }),
    );
    const service = yield* CloudSpeech.CloudSpeech;
    const settings = yield* ServerSettings.ServerSettingsService;
    const transcribe = (options: Partial<SpeechTranscriptionOptions> = {}) =>
      service
        .transcribe("neon", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechCustomWords: [{ term: "T3 Code", aliases: ["tea three code"] }],
          speechHints: ["genesis", "sorry"],
          ...options,
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const sent = async (index: number) => {
      const [url, init] = upstream.mock.calls[index]!;
      return {
        url: String(url),
        key: new Headers(init?.headers).get("x-goog-api-key"),
        body: JSON.parse(await new Response(init?.body).text()),
      };
    };
    expect(yield* Effect.flip(transcribe())).toMatchObject({ reason: "missing-key" });
    expect(upstream).not.toHaveBeenCalled();
    yield* service.setKey("neon", Redacted.make("gemini-key"));
    expect((yield* settings.getSettings).cloudSpeechCredentials.gemini).toBe("gemini-key");
    expect((yield* service.configured()).neon).toBe(true);
    expect(yield* transcribe()).toBe("Hello, T3 Code.");
    const plain = yield* Effect.promise(() => sent(0));
    expect(plain.url).toBe("http://127.0.0.1:8750/transcribe");
    expect(plain.key).toBe("gemini-key");
    expect(plain.body).toEqual({
      audio: expect.any(String),
      mime: "audio/wav",
      model: "helium",
      free: true,
      terms: [
        { term: "genesis" },
        { term: "sorry" },
        { term: "T3 Code", hint: "may sound like: tea three code" },
      ],
    });
    expect(Buffer.from(plain.body.audio, "base64").toString("ascii", 0, 4)).toBe("RIFF");
    // Only an option the user turned on adds context; the correction word is no term.
    yield* transcribe({
      speechLanguage: "pt",
      speechTranslateToEnglish: true,
      speechCorrectionWord: "sorry",
      speechCustomWords: [],
    });
    const options = yield* Effect.promise(() => sent(1));
    expect(options.body.terms).toEqual([{ term: "genesis" }]);
    expect(options.body.language).toBeUndefined();
    expect(options.body.context).toEqual([
      "Write the transcript translated into English.",
      'When the speaker says "sorry", keep that word exactly as said: a later step acts on it.',
    ]);
    yield* transcribe({ speechLanguage: "pt", speechCustomWords: [], speechHints: [] });
    const language = yield* Effect.promise(() => sent(2));
    expect(language.body).toEqual({
      audio: expect.any(String),
      mime: "audio/wav",
      model: "helium",
      free: true,
      language: "pt",
    });
    // T3 One's Ogg Opus goes through as it is, of any length.
    const ogg = new TextEncoder().encode("OggS opus pages");
    yield* service
      .transcribe("neon", ogg, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, undefined, "ogg")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const compressed = yield* Effect.promise(() => sent(3));
    expect(compressed.body.mime).toBe("audio/ogg");
    expect(Buffer.from(compressed.body.audio, "base64")).toEqual(Buffer.from(ogg));
  }).pipe(
    Effect.provide(
      CloudSpeech.layer.pipe(
        Layer.provideMerge(VoiceService.layer),
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  ),
);

it.effect.each([
  [401, "rejected-key", "rejected-key"],
  [429, "rate-limit", "rate-limit"],
  [503, "model-unavailable", "model-unavailable"],
  [400, "bad-request", "unavailable"],
  [503, "unavailable", "unavailable"],
] as const)(
  "maps the voice service's refusal of a Neon transcription (%i %s)",
  ([status, refusal, reason]) =>
    Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      yield* service.setKey("neon", Redacted.make("gemini-key"));
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json({ error: "Refused.", reason: refusal, usage: [] }, { status }),
      );
      const error = yield* Effect.flip(
        service
          .transcribe(
            "neon",
            new Uint8Array(new Float32Array([0, 0.5]).buffer),
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          )
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      );
      expect(error).toMatchObject({ _tag: "CloudSpeechError", provider: "neon", reason });
    }).pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(VoiceService.layer),
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    ),
);

it.effect(
  "prewarms the OpenRouter catalog on an OpenRouter key check without weakening the ZDR guard",
  () => {
    const catalogRequested = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Response>();
    let catalogRequests = 0;
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (!new URL(String(input)).pathname.endsWith("/models"))
        return Response.json({ text: "hello" });
      catalogRequests += 1;
      catalogRequested.resolve();
      return await catalog.promise;
    });
    const cloudLayer = CloudSpeech.layer.pipe(
      Layer.provide(VoiceService.layer),
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    );
    return Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer);
      const transcribe = (model: string) =>
        service.transcribe(
          "openrouter",
          pcm,
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        );

      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: false });
      yield* service.setKey("openrouter", Redacted.make("router-key"));
      expect(yield* service.configured()).toMatchObject({ openrouter: true });
      expect(yield* service.configured("openai")).toMatchObject({ openrouter: true });
      expect(catalogRequests).toBe(0);

      // The key check answers while the catalog fetch is still pending.
      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: true });
      yield* Effect.promise(() => catalogRequested.promise);
      const pending = yield* transcribe("acme/transcribe-1").pipe(Effect.forkChild);
      catalog.resolve(Response.json({ data: [{ id: "acme/transcribe-1" }] }));
      expect(yield* Fiber.join(pending)).toBe("hello");

      expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
        provider: "openrouter",
        reason: "model-unavailable",
      });
      expect(catalogRequests).toBe(1);
    }).pipe(
      Effect.provide(cloudLayer),
      Effect.provideService(FetchHttpClient.Fetch, withVoiceService(upstream)),
    );
  },
);
