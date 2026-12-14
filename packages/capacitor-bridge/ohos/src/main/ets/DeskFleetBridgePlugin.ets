import { AbilityConstant, common, StartOptions, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { connection } from '@kit.NetworkKit';
import { vibrator } from '@kit.SensorServiceKit';
import {
  CapacitorPlugin,
  JSObject,
  PluginCall,
  readWantStringParam,
} from '@yet-another-ai/cap-ohos';
import {
  portsCall as nativePortsCall,
  portsCloseAll as nativePortsCloseAll,
  portsInit as nativePortsInit,
  testNat as nativeTestNat,
  viewerSendCommand,
  viewerStart,
  viewerStop,
} from 'libnsh_platform_harmonyos.so';
import {
  createDefaultViewerUiEnvelope,
  extractRemoteClipboardText,
  isClipboardSharingEnabled,
  isViewerClosedEvent,
  parseNatResponse,
  parsePortCommandMeta,
  parseViewerUiCommand,
  requestCloseRemoteDesktopAbility,
  serializeClosePortPeer,
  setClipboardSharingEnabled,
  setRemoteDesktopCloseHandler,
  setViewerEventEmitter,
  setViewerUiEnvelope,
} from './ViewerProtocol';

let nextPluginInstanceId: number = 1;
const livePlugins: Set<DeskFleetBridgePlugin> = new Set<DeskFleetBridgePlugin>();
let portsInitialized: boolean = false;
let activeViewerOwnerId: number = 0;
let activeViewerPlugin: DeskFleetBridgePlugin | null = null;

export function attachRemoteDesktopAbilityContext(ctx: common.UIAbilityContext): void {
  setRemoteDesktopCloseHandler((): void => {
    try {
      ctx.terminateSelf().catch((): void => {});
    } catch {
      // Ignore if ability already terminated.
    }
  });
}

export function detachRemoteDesktopAbilityContext(): void {
  setRemoteDesktopCloseHandler(null);
  if (activeViewerPlugin !== null) {
    const owner = activeViewerPlugin;
    activeViewerOwnerId = 0;
    activeViewerPlugin = null;
    viewerStop();
    setViewerEventEmitter(null);
    owner.notifyListeners('viewerEvent', new JSObject().put('payload', '{"type":"closed"}'), true);
  }
}

export class DeskFleetBridgePlugin extends CapacitorPlugin {
  static readonly PLUGIN_NAME: string = 'DeskFleetBridge';
  private readonly instanceId: number = nextPluginInstanceId++;
  private readonly ownedPortPeers: Set<string> = new Set<string>();

  override load(): void {
    livePlugins.add(this);
  }

  override handleOnDestroy(): void {
    livePlugins.delete(this);
    if (activeViewerOwnerId === this.instanceId) {
      this.stopViewerSessionInternal();
    }
    if (livePlugins.size === 0) {
      if (portsInitialized) {
        portsInitialized = false;
        try {
          nativePortsCloseAll();
        } catch {
          // Ignore native teardown error.
        }
      }
    } else {
      this.ownedPortPeers.forEach((peerId: string): void => {
        try {
          nativePortsCall(serializeClosePortPeer(peerId));
        } catch {
          // Ignore already-closed peer.
        }
      });
    }
    this.ownedPortPeers.clear();
    super.handleOnDestroy();
  }

  override getPluginMethods(): Array<string> {
    return [
      'windowBootstrap',
      'openSessionWindow',
      'openExternal',
      'open',
      'send',
      'close',
      'portsCall',
      'testNat',
      'haptic',
      'getNetworkCost',
      'getInstallSource',
      'setTelemetryConsent',
      'setTelemetryUserId',
      'logTelemetryEvent',
      'setSelectionMenu',
      'speechStatus',
      'startSpeech',
      'stopSpeech',
      'cancelSpeech',
      'outlineAudioStatus',
      'startOutlineAudio',
      'stopOutlineAudio',
    ];
  }

  override invoke(methodName: string, call: PluginCall): void {
    if (methodName === 'windowBootstrap') {
      this.windowBootstrap(call);
      return;
    }
    if (methodName === 'openSessionWindow') {
      this.openSessionWindow(call);
      return;
    }
    if (methodName === 'openExternal') {
      this.openExternal(call);
      return;
    }
    if (methodName === 'open') {
      this.openViewer(call);
      return;
    }
    if (methodName === 'send') {
      this.sendViewer(call);
      return;
    }
    if (methodName === 'close') {
      this.closeViewer(call);
      return;
    }
    if (methodName === 'portsCall') {
      this.portsCall(call);
      return;
    }
    if (methodName === 'testNat') {
      this.testNat(call);
      return;
    }
    if (methodName === 'haptic') {
      this.haptic(call);
      return;
    }
    if (methodName === 'getNetworkCost') {
      this.getNetworkCost(call);
      return;
    }
    if (methodName === 'getInstallSource') {
      call.resolve(new JSObject().put('installerPackageName', null));
      return;
    }
    if (
      methodName === 'setTelemetryConsent' ||
      methodName === 'setTelemetryUserId' ||
      methodName === 'logTelemetryEvent'
    ) {
      call.resolve(new JSObject().put('configured', false));
      return;
    }
    if (methodName === 'setSelectionMenu') {
      call.resolve();
      return;
    }
    if (methodName === 'speechStatus') {
      call.resolve(new JSObject().put('supported', false));
      return;
    }
    if (methodName === 'startSpeech') {
      call.unavailable('Speech dictation is not yet implemented on HarmonyOS NEXT');
      return;
    }
    if (methodName === 'stopSpeech' || methodName === 'cancelSpeech') {
      call.resolve();
      return;
    }
    if (methodName === 'outlineAudioStatus') {
      call.resolve(new JSObject().put('supported', false).put('active', false));
      return;
    }
    if (methodName === 'startOutlineAudio') {
      call.resolve(new JSObject().put('started', false));
      return;
    }
    if (methodName === 'stopOutlineAudio') {
      call.resolve();
      return;
    }
    call.unimplemented();
  }

  private openViewer(call: PluginCall): void {
    const host = this.host;
    if (!host) {
      call.unavailable('Bridge context unavailable');
      return;
    }
    if (activeViewerPlugin !== null && activeViewerPlugin !== this) {
      activeViewerPlugin.notifyListeners('viewerEvent', new JSObject().put('payload', '{"type":"closed"}'), true);
    }
    activeViewerOwnerId = this.instanceId;
    activeViewerPlugin = this;
    setClipboardSharingEnabled(true);
    setViewerUiEnvelope(createDefaultViewerUiEnvelope());

    const emitToWeb = (payload: string): void => {
      if (activeViewerOwnerId !== this.instanceId) {
        return;
      }
      if (isClipboardSharingEnabled()) {
        const clipText = extractRemoteClipboardText(payload);
        if (clipText !== null) {
          try {
            const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, clipText);
            pasteboard.getSystemPasteboard().setData(data).catch((): void => {});
          } catch {
            // Ignore pasteboard write errors.
          }
        }
      }
      this.notifyListeners('viewerEvent', new JSObject().put('payload', payload), true);
      if (isViewerClosedEvent(payload)) {
        requestCloseRemoteDesktopAbility();
      }
    };

    setViewerEventEmitter(emitToWeb);
    viewerStart((payload: string): void => {
      emitToWeb(payload);
    });

    const ctx = host.getContext();
    const want: Want = {
      bundleName: ctx.abilityInfo.bundleName,
      abilityName: 'RemoteDesktopAbility',
    };
    ctx.startAbility(want)
      .then((): void => {
        call.resolve();
      })
      .catch((err: Error): void => {
        this.stopViewerSessionInternal();
        call.reject(err.message ?? 'Failed to open RemoteDesktopAbility');
      });
  }

  private sendViewer(call: PluginCall): void {
    const command = call.getString('command');
    if (!command || command.length === 0) {
      call.reject('Missing command payload');
      return;
    }
    if (activeViewerOwnerId !== this.instanceId) {
      call.reject('Viewer session is no longer active in this window');
      return;
    }
    const uiEnvelope = parseViewerUiCommand(command);
    if (uiEnvelope !== null) {
      setViewerUiEnvelope(uiEnvelope);
    }
    try {
      viewerSendCommand(command);
      call.resolve();
    } catch (e) {
      const err = e as Error;
      call.reject(err.message ?? 'Failed to send viewer command');
    }
  }

  private closeViewer(call: PluginCall): void {
    if (activeViewerOwnerId !== this.instanceId) {
      call.resolve();
      return;
    }
    this.stopViewerSessionInternal();
    call.resolve();
  }

  private stopViewerSessionInternal(): void {
    activeViewerOwnerId = 0;
    activeViewerPlugin = null;
    setViewerEventEmitter(null);
    try {
      viewerStop();
    } catch {
      // Ignore native stop failure.
    }
    requestCloseRemoteDesktopAbility();
  }

  private portsCall(call: PluginCall): void {
    const request = call.getString('request');
    if (!request || request.length === 0) {
      call.reject('Missing port forwarding request');
      return;
    }
    const meta = parsePortCommandMeta(request);
    if (meta.peerId.length > 0) {
      if (meta.op === 'create') {
        this.ownedPortPeers.add(meta.peerId);
      } else if (meta.op === 'close') {
        this.ownedPortPeers.delete(meta.peerId);
      }
    }
    if (!portsInitialized) {
      portsInitialized = true;
      nativePortsInit((payload: string): void => {
        const obj = new JSObject().put('payload', payload);
        livePlugins.forEach((plugin: DeskFleetBridgePlugin): void => {
          plugin.notifyListeners('portsEvent', obj);
        });
      });
    }
    try {
      const response: string = nativePortsCall(request);
      call.resolve(new JSObject().put('response', response));
    } catch (e) {
      const err = e as Error;
      call.reject(err.message ?? 'Failed to invoke port forwarding');
    }
  }

  private testNat(call: PluginCall): void {
    const server = call.getString('server');
    if (!server || server.length === 0) {
      call.reject('Missing STUN server');
      return;
    }
    nativeTestNat(server, (rawJson: string): void => {
      const parsed = parseNatResponse(rawJson);
      if (parsed.error !== null) {
        call.reject(parsed.error);
      } else if (parsed.resultJson !== null) {
        call.resolve(JSObject.fromJSONString(parsed.resultJson));
      } else {
        call.reject('Missing NAT test result');
      }
    });
  }

  private windowBootstrap(call: PluginCall): void {
    const result = new JSObject().put('supportsMultipleWindows', true);
    const initialWant = this.host?.getInitialWant() ?? null;
    const params = initialWant?.parameters;
    const sessionId = readWantStringParam(params, 'sessionId');
    if (sessionId !== null) {
      const initialSession = new JSObject().put('sessionId', sessionId);
      const teamId = readWantStringParam(params, 'teamId');
      const machineId = readWantStringParam(params, 'machineId');
      if (teamId !== null) {
        initialSession.put('teamId', teamId);
      }
      if (machineId !== null) {
        initialSession.put('machineId', machineId);
      }
      result.put('initialSession', initialSession);
    }
    call.resolve(result);
  }

  private openSessionWindow(call: PluginCall): void {
    const host = this.host;
    if (!host) {
      call.unavailable('Bridge context unavailable');
      return;
    }
    const sessionId = call.getString('sessionId');
    if (!sessionId || sessionId.length === 0) {
      call.reject('Missing sessionId');
      return;
    }
    const params: Record<string, Object> = {
      'sessionId': sessionId,
    };
    const teamId = call.getString('teamId');
    const machineId = call.getString('machineId');
    if (teamId && teamId.length > 0) {
      params['teamId'] = teamId;
    }
    if (machineId && machineId.length > 0) {
      params['machineId'] = machineId;
    }
    const ctx = host.getContext();
    const want: Want = {
      bundleName: ctx.abilityInfo.bundleName,
      abilityName: 'SessionWindowAbility',
      parameters: params,
    };

    let useSplitSecondary = false;
    try {
      const devType = deviceInfo.deviceType;
      if (devType === 'tablet' || devType === 'foldable') {
        const win = host.getMainWindow();
        const status = win ? win.getWindowStatus() : window.WindowStatusType.UNDEFINED;
        if (
          status !== window.WindowStatusType.FLOATING &&
          status !== window.WindowStatusType.MAXIMIZE
        ) {
          useSplitSecondary = true;
        }
      }
    } catch {
      useSplitSecondary = false;
    }

    if (useSplitSecondary) {
      const splitOptions: StartOptions = {
        windowMode: AbilityConstant.WindowMode.WINDOW_MODE_SPLIT_SECONDARY,
      };
      ctx.startAbility(want, splitOptions)
        .then((): void => {
          call.resolve();
        })
        .catch((): void => {
          ctx.startAbility(want)
            .then((): void => {
              call.resolve();
            })
            .catch((err: Error): void => {
              call.reject(err.message ?? 'Failed to start SessionWindowAbility');
            });
        });
      return;
    }

    ctx.startAbility(want)
      .then((): void => {
        call.resolve();
      })
      .catch((err: Error): void => {
        call.reject(err.message ?? 'Failed to start SessionWindowAbility');
      });
  }

  private openExternal(call: PluginCall): void {
    const host = this.host;
    if (!host) {
      call.unavailable('Bridge context unavailable');
      return;
    }
    const url = call.getString('url');
    if (!url || (!url.toLowerCase().startsWith('https://') && !url.toLowerCase().startsWith('http://'))) {
      call.reject('Invalid external URL');
      return;
    }
    const ctx = host.getContext();
    const browsableWant: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: url,
    };
    ctx.startAbility(browsableWant)
      .then((): void => {
        call.resolve();
      })
      .catch((): void => {
        const fallbackWant: Want = {
          action: 'ohos.want.action.viewData',
          uri: url,
        };
        ctx.startAbility(fallbackWant)
          .then((): void => {
            call.resolve();
          })
          .catch((err: Error): void => {
            call.reject(err.message ?? 'Failed to open external URL');
          });
      });
  }

  private haptic(call: PluginCall): void {
    const kind = call.getString('kind', 'tick') ?? 'tick';
    const effectId = kind === 'activate' ? 'haptic.clock.timer' : 'haptic.effect.soft';
    try {
      vibrator.startVibration(
        {
          type: 'preset',
          effectId: effectId,
          count: 1,
        },
        {
          usage: 'touch',
        },
      ).catch((): void => {});
    } catch {
      // Optional permission / emulator without haptic motor.
    }
    call.resolve();
  }

  private getNetworkCost(call: PluginCall): void {
    let metered = false;
    try {
      const netHandle = connection.getDefaultNetSync();
      const caps = connection.getNetCapabilitiesSync(netHandle);
      const capList = caps.networkCap ?? [];
      metered = !capList.includes(connection.NetCap.NET_CAPABILITY_NOT_METERED);
    } catch {
      metered = false;
    }
    call.resolve(new JSObject().put('metered', metered));
  }
}
