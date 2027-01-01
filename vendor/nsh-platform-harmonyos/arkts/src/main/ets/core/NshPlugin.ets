import { createEditors, createWebViews } from "./NshFeatures";
import {
  EditorCommand,
  EditorSettings,
  EditorsDriver,
  NshRuntimeContext,
  WebCommand,
  WebSettings,
  WebViewsDriver,
} from "./NshRuntimeTypes";
import { NativeViews, Settings } from "./NativeViews";

export interface Batch {
  editors: EditorSettings[];
  commands: EditorCommand[];
  removeEditors: number[];
  views: Settings[];
  removeViews: number[];
  webs: WebSettings[];
  webCommands: WebCommand[];
  removeWebs: number[];
}

/** Instance-owned SDK fragments (editors, menus/textures, WebViews) for one UIContext attachment. */
export class NshPlugin {
  private editors?: EditorsDriver = createEditors();
  private views: NativeViews = new NativeViews();
  private webs?: WebViewsDriver = createWebViews();

  apply(batch: Batch, context: NshRuntimeContext): void {
    if (!context.isActive()) {
      throw new Error("NSH SDK session is inactive");
    }
    context.getUIContext();
    let failure: Error | undefined;
    let editorsFailed = false;
    let websFailed = false;
    const runStep = (step: () => void, onError?: () => void): void => {
      try {
        step();
      } catch (error) {
        onError?.();
        failure ??= error instanceof Error ? error : new Error(String(error));
      }
    };
    runStep(
      (): void => this.editors?.remove(batch.removeEditors, context),
      (): void => {
        editorsFailed = true;
      },
    );
    runStep(
      (): void => this.webs?.remove(batch.removeWebs, context),
      (): void => {
        websFailed = true;
      },
    );
    runStep((): void =>
      this.editors?.update(batch.editors, editorsFailed ? [] : batch.commands, context),
    );
    runStep((): void => this.views.update(batch.views, context));
    runStep((): void => this.views.remove(batch.removeViews, context));
    runStep((): void =>
      this.webs?.update(batch.webs, websFailed ? [] : batch.webCommands, context),
    );
    if (failure) {
      throw failure;
    }
  }

  dispose(context: NshRuntimeContext): void {
    try {
      this.webs?.dispose(context);
    } finally {
      try {
        this.views.dispose(context);
      } finally {
        this.editors?.dispose(context);
      }
    }
  }

  async settled(): Promise<void> {
    await this.views.settled();
  }
}
