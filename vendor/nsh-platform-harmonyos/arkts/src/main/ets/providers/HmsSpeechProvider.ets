import type speechRecognizer from "@hms.ai.speechRecognizer";
import {
  defaultMapSpeechError,
  NshSpeechCreateParams,
  NshSpeechEngine,
  NshSpeechLanguageQuery,
  NshSpeechListener,
  NshSpeechProvider,
  NshSpeechProviderError,
  NshSpeechStartParams,
} from "./PlatformProviderTypes";

class HmsSpeechEngineAdapter implements NshSpeechEngine {
  private readonly inner: speechRecognizer.SpeechRecognitionEngine;

  constructor(inner: speechRecognizer.SpeechRecognitionEngine) {
    this.inner = inner;
  }

  async listLanguages(params: NshSpeechLanguageQuery): Promise<string[]> {
    return await this.inner.listLanguages({ sessionId: params.sessionId });
  }

  setListener(listener: NshSpeechListener): void {
    this.inner.setListener({
      onStart: (sessionId: string, message: string): void => {
        listener.onStart(sessionId, message);
      },
      onEvent: (sessionId: string, eventType: number, message: string): void => {
        listener.onEvent(sessionId, eventType, message);
      },
      onResult: (
        sessionId: string,
        result: speechRecognizer.SpeechRecognitionResult,
      ): void => {
        listener.onResult(sessionId, {
          result: result.result,
          isFinal: result.isFinal,
        });
      },
      onComplete: (sessionId: string, message: string): void => {
        listener.onComplete(sessionId, message);
      },
      onError: (sessionId: string, errorCode: number, errorMessage: string): void => {
        listener.onError(sessionId, errorCode, errorMessage);
      },
    });
  }

  startListening(params: NshSpeechStartParams): void {
    this.inner.startListening({
      sessionId: params.sessionId,
      audioInfo: {
        audioType: params.audioInfo.audioType,
        sampleRate: params.audioInfo.sampleRate,
        soundChannel: params.audioInfo.soundChannel,
        sampleBit: params.audioInfo.sampleBit,
      },
    });
  }

  writeAudio(sessionId: string, audio: Uint8Array): void {
    this.inner.writeAudio(sessionId, audio);
  }

  finish(sessionId: string): void {
    this.inner.finish(sessionId);
  }

  cancel(sessionId: string): void {
    this.inner.cancel(sessionId);
  }

  shutdown(): void {
    this.inner.shutdown();
  }
}

export class HmsSpeechProvider implements NshSpeechProvider {
  isAvailable(): boolean {
    return canIUse("SystemCapability.AI.SpeechRecognizer");
  }

  async createEngine(params: NshSpeechCreateParams): Promise<NshSpeechEngine> {
    if (!this.isAvailable()) {
      throw new NshSpeechProviderError(
        1002200008,
        "speechRecognizer is not supported on this device",
      );
    }
    const engine: speechRecognizer.SpeechRecognitionEngine = await import(
      "@hms.ai.speechRecognizer"
    ).then(
      (recognizer): Promise<speechRecognizer.SpeechRecognitionEngine> =>
        recognizer.default.createEngine({
          language: params.language,
          online: params.online,
        }),
      (error: Error): Promise<speechRecognizer.SpeechRecognitionEngine> => {
        throw new NshSpeechProviderError(1002200008, String(error));
      },
    );
    return new HmsSpeechEngineAdapter(engine);
  }

  mapErrorCode(code?: number): string {
    return defaultMapSpeechError(code);
  }
}
