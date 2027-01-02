import { common } from "@kit.AbilityKit";
import type { ShareDriver, SystemReply, SystemRequest } from "../core/NshRuntimeTypes";
import { getPlatformProviders, type NshShareAnchor } from "../providers/PlatformProviders";

export class NativeShare implements ShareDriver {
  private readonly pending: Map<number, () => void> = new Map();

  async show(
    context: common.UIAbilityContext,
    key: number,
    request: SystemRequest,
    live: () => boolean,
    anchor?: NshShareAnchor,
  ): Promise<SystemReply> {
    try {
      const result = await getPlatformProviders().share.show(
        context,
        {
          paths: request.paths,
          text: request.text,
          uri: request.uri,
          title: request.title,
          anchor,
        },
        live,
        (cancel: () => void): void => {
          if (!live()) {
            try {
              cancel();
            } catch {}
            return;
          }
          this.pending.set(key, cancel);
        },
      );
      return {
        phase: result.phase,
        text: result.text,
        error: result.error,
      };
    } finally {
      this.pending.delete(key);
    }
  }

  cancel(key: number): void {
    const fn = this.pending.get(key);
    this.pending.delete(key);
    if (fn !== undefined) {
      try {
        fn();
      } catch {}
    }
  }

  close(): void {
    const active = Array.from(this.pending.values());
    this.pending.clear();
    for (const cancel of active) {
      try {
        cancel();
      } catch {}
    }
  }
}
