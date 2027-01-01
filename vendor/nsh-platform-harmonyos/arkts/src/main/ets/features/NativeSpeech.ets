import { abilityAccessCtrl, common } from "@kit.AbilityKit";
import audio from "@ohos.multimedia.audio";
import i18n from "@ohos.i18n";
import { SpeechDriver, SpeechReply } from "../core/NshRuntimeTypes";
import {
  defaultMapSpeechError,
  getPlatformProviders,
  NshSpeechEngine,
  NshSpeechListener,
  NshSpeechRecognitionResult,
} from "../providers/PlatformProviders";

export { SpeechReply };

const STOP_TIMEOUT_MS = 3000;
const CREATE_ENGINE_PARAMS_REJECTED = 1002200001;
const INVALID_PARAM_ERROR = 401;

interface ErrorCarrier {
  code?: number;
  message?: string;
}

function extractErrorCode(error: Object | undefined | null): number | undefined {
  if (error === undefined || error === null || typeof error !== "object") {
    return undefined;
  }
  const code = (error as ErrorCarrier).code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function formatError(error: Object | undefined | null): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (typeof error === "object") {
    const carrier = error as ErrorCarrier;
    const code =
      typeof carrier.code === "number" && Number.isFinite(carrier.code) ? carrier.code : undefined;
    const message =
      typeof carrier.message === "string" && carrier.message.length > 0
        ? carrier.message
        : undefined;
    if (code !== undefined && message !== undefined) {
      return `${code}: ${message}`;
    }
    if (code !== undefined) {
      return `code ${code}`;
    }
    if (message !== undefined) {
      return message;
    }
  }
  return String(error);
}

function mapSpeechError(code?: number): string {
  const provider = getPlatformProviders().speech;
  if (provider.mapErrorCode !== undefined) {
    return provider.mapErrorCode(code);
  }
  return defaultMapSpeechError(code);
}

class Recognition {
  readonly key: number;
  readonly reply: (event: SpeechReply) => void;
  readonly scheduleRelease: (work: () => Promise<void>) => void;
  engine?: NshSpeechEngine;
  microphone?: audio.AudioCapturer;
  ended: boolean = false;
  stopping: boolean = false;
  listening: boolean = false;
  pending: Uint8Array = new Uint8Array(0);
  committed: string = "";
  draft: string = "";
  lastInterimText: string = "";
  stopTimer?: number;

  constructor(
    key: number,
    reply: (event: SpeechReply) => void,
    scheduleRelease: (work: () => Promise<void>) => void,
  ) {
    this.key = key;
    this.reply = reply;
    this.scheduleRelease = scheduleRelease;
  }

  applyResult(result: NshSpeechRecognitionResult): string {
    const clause = result.result ?? "";
    if (result.isFinal) {
      this.committed += clause;
      this.draft = "";
    } else {
      this.draft = clause;
    }
    return this.fullTranscript();
  }

  fullTranscript(): string {
    return this.committed + this.draft;
  }

  clearStopTimer(): void {
    if (this.stopTimer !== undefined) {
      clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
    }
  }

  async release(): Promise<void> {
    this.clearStopTimer();
    const microphone = this.microphone;
    this.microphone = undefined;
    if (microphone) {
      try {
        microphone.off("readData");
        await microphone.stop();
      } catch {
      } finally {
        await microphone.release();
      }
    }
    const engine = this.engine;
    this.engine = undefined;
    if (engine) {
      try {
        engine.cancel(String(this.key));
      } catch {
      } finally {
        engine.shutdown();
      }
    }
    this.pending = new Uint8Array(0);
  }

  end(error?: string, silent: boolean = false): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.clearStopTimer();
    if (!silent) {
      this.reply({ phase: "end", error });
    }
    this.scheduleRelease((): Promise<void> => this.release());
  }
}

export class NativeSpeech implements SpeechDriver {
  private readonly context: common.UIAbilityContext;
  private current?: Recognition;
  private teardown: Promise<void> = Promise.resolve();
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  private enqueueRelease(work: () => Promise<void>): void {
    this.teardown = this.teardown
      .then(work)
      .catch((reason: Object) => console.error(`NSH speech release: ${formatError(reason)}`));
  }

  async start(
    key: number,
    language: string | undefined,
    interim: boolean,
    reply: (event: SpeechReply) => void,
  ): Promise<void> {
    this.current?.end();
    const waitForPrev = this.teardown;
    const session = new Recognition(key, reply, (work: () => Promise<void>): void =>
      this.enqueueRelease(work),
    );
    this.current = session;
    const live = (): boolean => !this.closed && !session.ended && this.current === session;
    try {
      await waitForPrev;
      if (!live()) {
        return;
      }
      const provider = getPlatformProviders().speech;
      if (!provider.isAvailable()) {
        session.end("unavailable");
        return;
      }
      const granted = await abilityAccessCtrl
        .createAtManager()
        .requestPermissionsFromUser(this.context, ["ohos.permission.MICROPHONE"]);
      if (!live()) {
        return;
      }
      if (granted.authResults.some((value: number) => value !== 0)) {
        session.end("not-allowed");
        return;
      }
      if (session.stopping) {
        session.end();
        return;
      }
      const requested = language || i18n.System.getSystemLanguage();
      const normalized = requested.replace(/_/g, "-");
      const lower = normalized.toLowerCase();
      const locale = ["zh", "zh-hans", "zh-hans-cn", "zh-cn"].includes(lower)
        ? "zh-CN"
        : normalized;
      let engine: NshSpeechEngine | undefined = undefined;
      try {
        engine = await provider.createEngine({ language: locale, online: 1 });
      } catch (error) {
        console.warn(`NSH speech createEngine(${locale}): ${formatError(error as Object)}`);
        if (!live()) {
          return;
        }
        const code = extractErrorCode(error as Object);
        const mapped = mapSpeechError(code);
        if (mapped !== "failed") {
          session.end(mapped);
          return;
        }
        if (
          (code === CREATE_ENGINE_PARAMS_REJECTED || code === INVALID_PARAM_ERROR) &&
          locale !== "zh-CN"
        ) {
          // Core Speech Kit rejects unsupported locales in createEngine with
          // 1002200001 before listLanguages can run. Probe the baseline locale
          // to distinguish an unsupported language from an unavailable service.
          let probe: NshSpeechEngine | undefined = undefined;
          try {
            probe = await provider.createEngine({ language: "zh-CN", online: 1 });
          } catch (probeError) {
            console.warn(`NSH speech probe(zh-CN): ${formatError(probeError as Object)}`);
            if (live()) {
              const probeMapped = mapSpeechError(extractErrorCode(probeError as Object));
              session.end(probeMapped !== "failed" ? probeMapped : "unavailable");
            }
            return;
          }
          let outcome = "language-not-supported";
          try {
            if (!live()) {
              return;
            }
            const supported = await probe.listLanguages({ sessionId: String(key) });
            const isSupported =
              supported.length > 0 &&
              supported.some(
                (s: string) => s.replace(/_/g, "-").toLowerCase() === locale.toLowerCase(),
              );
            outcome = isSupported ? "unavailable" : "language-not-supported";
          } catch {
            outcome = "language-not-supported";
          } finally {
            probe.shutdown();
          }
          if (live()) {
            session.end(outcome);
          }
          return;
        }
        session.end(code === CREATE_ENGINE_PARAMS_REJECTED ? "unavailable" : "failed");
        return;
      }
      if (engine === undefined) {
        return;
      }
      const activeEngine: NshSpeechEngine = engine;
      if (!live()) {
        activeEngine.shutdown();
        return;
      }
      session.engine = activeEngine;
      const supported = await activeEngine.listLanguages({ sessionId: String(key) });
      if (!live()) {
        return;
      }
      if (
        supported.length > 0 &&
        !supported.some((s: string) => s.replace(/_/g, "-").toLowerCase() === locale.toLowerCase())
      ) {
        session.end("language-not-supported");
        return;
      }
      const listener: NshSpeechListener = {
        onStart: (_id: string, _message: string): void => {},
        onEvent: (_id: string, _code: number, _message: string): void => {},
        onResult: (_id: string, result: NshSpeechRecognitionResult): void => {
          if (!live()) {
            return;
          }
          const text = session.applyResult(result);
          if (interim && text.length > 0 && text !== session.lastInterimText) {
            session.lastInterimText = text;
            reply({ phase: "result", text, final: false });
          }
        },
        onComplete: (_id: string, _message: string): void => {
          if (!live()) {
            return;
          }
          const text = session.fullTranscript();
          if (text.length > 0) {
            reply({ phase: "result", text, final: true });
          }
          session.end();
        },
        onError: (_id: string, code: number, message: string): void => {
          if (live()) {
            console.warn(`NSH speech ${code}: ${message}`);
            session.end(mapSpeechError(code));
          }
        },
      };
      activeEngine.setListener(listener);
      const microphone = await audio.createAudioCapturer({
        streamInfo: {
          samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
          channels: audio.AudioChannel.CHANNEL_1,
          sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
          encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
        },
        capturerInfo: { source: audio.SourceType.SOURCE_TYPE_MIC, capturerFlags: 0 },
      });
      if (!live()) {
        await microphone.release();
        return;
      }
      session.microphone = microphone;
      if (session.stopping) {
        session.end();
        return;
      }
      activeEngine.startListening({
        sessionId: String(key),
        audioInfo: { audioType: "pcm", sampleRate: 16000, soundChannel: 1, sampleBit: 16 },
      });
      session.listening = true;
      microphone.on("readData", (buffer: ArrayBuffer): void => {
        if (!live() || session.stopping) {
          return;
        }
        const incoming = new Uint8Array(buffer);
        const bytes = new Uint8Array(session.pending.length + incoming.length);
        bytes.set(session.pending);
        bytes.set(incoming, session.pending.length);
        let offset = 0;
        try {
          for (; offset + 640 <= bytes.length; offset += 640) {
            activeEngine.writeAudio(String(key), bytes.slice(offset, offset + 640));
          }
          session.pending = bytes.slice(offset);
        } catch (error) {
          console.warn(`NSH speech audio: ${formatError(error as Object)}`);
          session.end("audio-capture");
        }
      });
      await microphone.start();
      if (!live()) {
        await session.release();
        return;
      }
      reply({ phase: "start" });
      if (session.stopping) {
        await this.finishListening(session, key);
      }
    } catch (error) {
      if (live()) {
        console.warn(`NSH speech start: ${formatError(error as Object)}`);
        const code = extractErrorCode(error as Object);
        session.end(code !== undefined ? mapSpeechError(code) : "failed");
      }
    }
  }

  private async finishListening(session: Recognition, key: number): Promise<void> {
    const microphone = session.microphone;
    const engine = session.engine;
    if (!microphone || !engine || !session.listening) {
      return;
    }
    try {
      microphone.off("readData");
      await microphone.stop();
      if (!session.ended && session.engine === engine) {
        engine.finish(String(key));
        session.stopTimer = setTimeout((): void => {
          if (!this.closed && !session.ended && this.current === session) {
            session.end();
          }
        }, STOP_TIMEOUT_MS);
      }
    } catch (error) {
      if (!session.ended) {
        console.warn(`NSH speech stop: ${formatError(error as Object)}`);
        session.end("failed");
      }
    }
  }

  async stop(key: number, abort: boolean): Promise<void> {
    const session = this.current;
    if (!session || session.key !== key || session.ended) {
      return;
    }
    if (abort) {
      session.end(undefined, true);
      return;
    }
    if (session.stopping) {
      return;
    }
    session.stopping = true;
    if (!session.listening) {
      return;
    }
    await this.finishListening(session, key);
  }

  close(): void {
    this.closed = true;
    this.current?.end("audio-capture");
    this.current = undefined;
  }
}
