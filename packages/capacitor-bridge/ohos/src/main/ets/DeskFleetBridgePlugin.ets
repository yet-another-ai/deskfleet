import { AbilityConstant, common, StartOptions, Want, wantAgent } from '@kit.AbilityKit';
import { url, util } from '@kit.ArkTS';
import { display, window } from '@kit.ArkUI';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { image } from '@kit.ImageKit';
import { connection } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { vibrator } from '@kit.SensorServiceKit';
import {
  CapBridge,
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
import { OhosFilesBridge } from './OhosFilesBridge';
import {
  serializeShareReceivedEvent,
  StagedShareFile,
} from './ShareInbox';
import { ShareReceivedSink } from './ShareTargetHandler';
import {
  clampPageCaptureCropRegion,
  clearBridgeViewerHost,
  clearSessionState,
  createDefaultViewerUiEnvelope,
  dispatchBridgeBackPress,
  extractRemoteClipboardText,
  isSessionClipboardSharingEnabled,
  isViewerClosedEvent,
  normalizeSessionId,
  parseNatResponse,
  parsePortCommandMeta,
  parseViewerUiCommand,
  serializeClosePortPeer,
  serializePresentationChangedEvent,
  setBridgeHostActions,
  setBridgeViewerPresentation,
  setSessionClipboardSharingEnabled,
  setSessionEventEmitter,
  setSessionUiEnvelope,
  ViewerPresentation,
} from './ViewerProtocol';

interface OhosViewerSession {
  sessionId: string;
  ownerId: number;
  owner: DeskFleetBridgePlugin;
  bridgeId: string;
  presentation: ViewerPresentation;
}

const PORTS_LOG_DOMAIN: number = 0x0000;
const PORTS_LOG_TAG: string = 'DeskFleetPorts';
let nextPluginInstanceId: number = 1;
const livePlugins: Set<DeskFleetBridgePlugin> = new Set<DeskFleetBridgePlugin>();
let portsInitialized: boolean = false;
let portsHostContext: common.UIAbilityContext | null = null;
const activePortPeers: Set<string> = new Set<string>();
const inFlightPortCreates: Map<string, number> = new Map<string, number>();
let portsGeneration: number = 0;
let continuousDesired: boolean = false;
let continuousContext: common.UIAbilityContext | null = null;
let continuousOp: Promise<void> = Promise.resolve();
let suspendDelayId: number | null = null;

interface PortCreateResult {
  localPort?: number;
}

interface PortCreateResponse {
  error?: Object | null;
  result?: PortCreateResult | null;
}

interface PortErrorEvent {
  kind?: string;
  peerId?: string;
}

function isPortCreateResponseSuccess(rawJson: string): boolean {
  try {
    const parsed = JSON.parse(rawJson) as PortCreateResponse;
    if (parsed.error !== undefined && parsed.error !== null) {
      return false;
    }
    const result = parsed.result;
    if (!result || typeof result !== 'object') {
      return false;
    }
    const localPort = result.localPort;
    return typeof localPort === 'number' && Number.isInteger(localPort) && localPort >= 1 && localPort <= 65535;
  } catch {
    return false;
  }
}

function parsePortErrorPeerId(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as PortErrorEvent;
    if (parsed.kind !== 'error') {
      return null;
    }
    const peerId = typeof parsed.peerId === 'string' ? parsed.peerId : '';
    return peerId.length > 0 ? peerId : null;
  } catch {
    return null;
  }
}

function isLoopbackWebUrl(rawUrl: string): boolean {
  try {
    const parsed = url.URL.parseURL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return false;
    }
    if (parsed.port === '') {
      return true;
    }
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

function cancelPortsSuspendDelay(): void {
  if (suspendDelayId === null) {
    return;
  }
  const id = suspendDelayId;
  suspendDelayId = null;
  try {
    backgroundTaskManager.cancelSuspendDelay(id);
  } catch {
    // Ignore already-cancelled delay errors.
  }
}

function requestPortsSuspendDelay(): void {
  if (continuousContext !== null || suspendDelayId !== null || activePortPeers.size === 0) {
    return;
  }
  try {
    const info = backgroundTaskManager.requestSuspendDelay('DeskFleet port forwarding', (): void => {
      cancelPortsSuspendDelay();
    });
    suspendDelayId = info.requestId;
  } catch (err) {
    hilog.warn(PORTS_LOG_DOMAIN, PORTS_LOG_TAG, 'Failed to request suspend delay: %{public}s', String(err));
  }
}

function syncPortsContinuousKeepalive(): void {
  const shouldRun = activePortPeers.size > 0;
  continuousDesired = shouldRun;
  if (!shouldRun) {
    cancelPortsSuspendDelay();
  }
  continuousOp = continuousOp.then(async (): Promise<void> => {
    if (continuousDesired && continuousContext === null) {
      const ctx = portsHostContext;
      if (!ctx) {
        return;
      }
      try {
        const info: wantAgent.WantAgentInfo = {
          wants: [
            {
              bundleName: ctx.abilityInfo.bundleName,
              abilityName: ctx.abilityInfo.name,
            },
          ],
          actionType: wantAgent.OperationType.START_ABILITY,
          requestCode: 0,
          actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
        };
        const agent = await wantAgent.getWantAgent(info);
        await backgroundTaskManager.startBackgroundRunning(
          ctx,
          backgroundTaskManager.BackgroundMode.DATA_TRANSFER,
          agent,
        );
        continuousContext = ctx;
        cancelPortsSuspendDelay();
        if (!continuousDesired) {
          continuousContext = null;
          await backgroundTaskManager.stopBackgroundRunning(ctx);
        }
      } catch (err) {
        hilog.warn(PORTS_LOG_DOMAIN, PORTS_LOG_TAG, 'Failed to start continuous task: %{public}s', String(err));
      }
    } else if (!continuousDesired && continuousContext !== null) {
      const ctx = continuousContext;
      continuousContext = null;
      try {
        await backgroundTaskManager.stopBackgroundRunning(ctx);
      } catch (err) {
        hilog.warn(PORTS_LOG_DOMAIN, PORTS_LOG_TAG, 'Failed to stop continuous task: %{public}s', String(err));
      }
    }
  });
}

function refreshPortsHostContext(destroyedContext: common.UIAbilityContext | null): void {
  if (destroyedContext !== null && portsHostContext !== destroyedContext) {
    return;
  }
  let next: common.UIAbilityContext | null = null;
  livePlugins.forEach((plugin: DeskFleetBridgePlugin): void => {
    if (next === null) {
      next = plugin.getHostContext();
    }
  });
  portsHostContext = next;
}
const viewerSessions: Map<string, OhosViewerSession> = new Map<string, OhosViewerSession>();

export class DeskFleetBridgePlugin extends CapacitorPlugin implements ShareReceivedSink {
  static readonly PLUGIN_NAME: string = 'DeskFleetBridge';
  private readonly instanceId: number = nextPluginInstanceId++;
  private readonly ownedPortPeers: Set<string> = new Set<string>();
  private readonly filesBridge: OhosFilesBridge = new OhosFilesBridge();
  private cachedBridgeId: string = '';

  getHostContext(): common.UIAbilityContext | null {
    return this.host ? this.host.getContext() : null;
  }

  override load(): void {
    livePlugins.add(this);
    if (this.host) {
      portsHostContext = this.host.getContext();
      this.filesBridge.sweepStaleOnce(portsHostContext);
    }
    const bridgeId = this.resolveBridgeId();
    setBridgeHostActions(bridgeId, {
      toggleDrawer: (sessionId: string, inDrawer: boolean): void => {
        const entry = viewerSessions.get(sessionId);
        if (entry && entry.ownerId === this.instanceId) {
          this.presentSession(entry, inDrawer);
        }
      },
      hideToBackground: (sessionId: string): void => {
        const entry = viewerSessions.get(sessionId);
        if (entry && entry.ownerId === this.instanceId) {
          this.hideSessionToBackground(entry);
        }
      },
      closeSession: (sessionId: string): void => {
        const entry = viewerSessions.get(sessionId);
        if (entry && entry.ownerId === this.instanceId) {
          this.retireSession(entry);
        }
      },
    });
  }

  emitShareReceived(files: Array<StagedShareFile>): void {
    if (files.length === 0) {
      return;
    }
    const payload = JSObject.fromJSONString(serializeShareReceivedEvent(files));
    this.notifyListeners('shareReceived', payload, true);
  }

  override handleOnBackPress(): boolean {
    return dispatchBridgeBackPress(this.resolveBridgeId());
  }

  override handleOnDestroy(): void {
    livePlugins.delete(this);
    this.filesBridge.dispose();
    this.retireOwnedSessions();
    clearBridgeViewerHost(this.resolveBridgeId());
    const destroyedContext = this.host ? this.host.getContext() : null;
    if (livePlugins.size === 0) {
      if (portsInitialized) {
        portsInitialized = false;
        try {
          nativePortsCloseAll();
        } catch {
          // Ignore native teardown error.
        }
      }
      portsGeneration += 1;
      activePortPeers.clear();
      inFlightPortCreates.clear();
      syncPortsContinuousKeepalive();
      portsHostContext = null;
    } else {
      this.ownedPortPeers.forEach((peerId: string): void => {
        try {
          nativePortsCall(serializeClosePortPeer(peerId));
        } catch {
          // Ignore already-closed peer.
        }
        inFlightPortCreates.delete(peerId);
        activePortPeers.delete(peerId);
      });
      refreshPortsHostContext(destroyedContext);
      syncPortsContinuousKeepalive();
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
      'present',
      'send',
      'close',
      'portsCall',
      'testNat',
      'haptic',
      'capturePage',
      'shareFileBegin',
      'shareFileAppend',
      'shareFilePresent',
      'shareFileAbort',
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
      'filesOpen',
      'filesChooseDirectory',
      'filesCall',
      'filesClose',
      'shareImport',
      'shareDiscard',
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
    if (methodName === 'present') {
      this.presentViewer(call);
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
    if (methodName === 'capturePage') {
      this.capturePage(call);
      return;
    }
    if (methodName === 'shareFileBegin') {
      if (!this.host) {
        call.unavailable('Bridge context unavailable');
        return;
      }
      this.filesBridge.shareFileBegin(this.host.getContext(), call);
      return;
    }
    if (methodName === 'shareFileAppend') {
      this.filesBridge.shareFileAppend(call);
      return;
    }
    if (methodName === 'shareFilePresent') {
      if (!this.host) {
        call.unavailable('Bridge context unavailable');
        return;
      }
      this.filesBridge.shareFilePresent(this.host.getContext(), call);
      return;
    }
    if (methodName === 'shareFileAbort') {
      this.filesBridge.shareFileAbort(call);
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
    if (methodName === 'filesOpen') {
      if (!this.host) {
        call.unavailable('Bridge context unavailable');
        return;
      }
      this.filesBridge.open(this.host.getContext(), call);
      return;
    }
    if (methodName === 'filesChooseDirectory') {
      this.filesBridge.chooseDirectory(call);
      return;
    }
    if (methodName === 'filesCall') {
      this.filesBridge.call(call);
      return;
    }
    if (methodName === 'filesClose') {
      this.filesBridge.close(call);
      return;
    }
    if (methodName === 'shareImport') {
      if (!this.host) {
        call.unavailable('Bridge context unavailable');
        return;
      }
      this.filesBridge.shareImport(this.host.getContext(), call);
      return;
    }
    if (methodName === 'shareDiscard') {
      if (!this.host) {
        call.unavailable('Bridge context unavailable');
        return;
      }
      this.filesBridge.shareDiscard(this.host.getContext(), call);
      return;
    }
    call.unimplemented();
  }

  private resolveBridgeId(): string {
    if (this.cachedBridgeId.length > 0) {
      return this.cachedBridgeId;
    }
    const bridges = CapBridge.getAllBridges();
    for (let i = 0; i < bridges.length; i++) {
      if (bridges[i].getPlugin(DeskFleetBridgePlugin.PLUGIN_NAME) === this) {
        this.cachedBridgeId = bridges[i].bridgeId;
        return this.cachedBridgeId;
      }
    }
    return `plugin-${this.instanceId}`;
  }

  private emitViewerEvent(sessionId: string, payload: string): void {
    this.notifyListeners(
      'viewerEvent',
      new JSObject().put('sessionId', sessionId).put('payload', payload),
      true,
    );
  }

  private notifyPresentationChanged(entry: OhosViewerSession, next: ViewerPresentation): void {
    if (entry.presentation === next) {
      return;
    }
    entry.presentation = next;
    entry.owner.emitViewerEvent(entry.sessionId, serializePresentationChangedEvent(next));
  }

  private presentSession(entry: OhosViewerSession, inDrawer: boolean): void {
    viewerSessions.forEach((other: OhosViewerSession): void => {
      if (other !== entry && other.bridgeId === entry.bridgeId && other.presentation !== 'hidden') {
        this.notifyPresentationChanged(other, 'hidden');
      }
    });
    setBridgeViewerPresentation(entry.bridgeId, {
      sessionId: entry.sessionId,
      inDrawer,
    });
    this.notifyPresentationChanged(entry, inDrawer ? 'drawer' : 'fullscreen');
  }

  private hideSessionToBackground(entry: OhosViewerSession): void {
    if (entry.presentation === 'hidden') {
      return;
    }
    setBridgeViewerPresentation(entry.bridgeId, {
      sessionId: null,
      inDrawer: false,
    });
    this.notifyPresentationChanged(entry, 'hidden');
  }

  private retireSession(entry: OhosViewerSession): void {
    if (viewerSessions.get(entry.sessionId) !== entry) {
      return;
    }
    viewerSessions.delete(entry.sessionId);
    const wasVisible = entry.presentation !== 'hidden';
    entry.presentation = 'hidden';
    clearSessionState(entry.sessionId);
    if (wasVisible) {
      setBridgeViewerPresentation(entry.bridgeId, {
        sessionId: null,
        inDrawer: false,
      });
    }
    try {
      viewerStop(entry.sessionId);
    } catch {
      // Ignore native stop failure.
    }
  }

  private retireOwnedSessions(): void {
    const owned: Array<OhosViewerSession> = [];
    viewerSessions.forEach((entry: OhosViewerSession): void => {
      if (entry.ownerId === this.instanceId) {
        owned.push(entry);
      }
    });
    for (let i = 0; i < owned.length; i++) {
      this.retireSession(owned[i]);
    }
  }

  private openViewer(call: PluginCall): void {
    if (!this.host) {
      call.unavailable('Bridge context unavailable');
      return;
    }
    const sessionId = normalizeSessionId(call.getString('sessionId'));
    const existing = viewerSessions.get(sessionId);
    if (existing) {
      this.retireSession(existing);
    }

    const bridgeId = this.resolveBridgeId();
    const entry: OhosViewerSession = {
      sessionId,
      ownerId: this.instanceId,
      owner: this,
      bridgeId,
      presentation: 'hidden',
    };
    viewerSessions.set(sessionId, entry);
    setSessionClipboardSharingEnabled(sessionId, true);
    setSessionUiEnvelope(sessionId, createDefaultViewerUiEnvelope());

    const emitToWeb = (payload: string): void => {
      if (viewerSessions.get(sessionId) !== entry) {
        return;
      }
      if (entry.presentation !== 'hidden' && isSessionClipboardSharingEnabled(sessionId)) {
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
      this.emitViewerEvent(sessionId, payload);
      if (isViewerClosedEvent(payload)) {
        this.retireSession(entry);
      }
    };

    setSessionEventEmitter(sessionId, emitToWeb);
    try {
      viewerStart(sessionId, (payload: string): void => {
        emitToWeb(payload);
      });
      this.presentSession(entry, false);
      call.resolve();
    } catch (e) {
      const err = e as Error;
      this.retireSession(entry);
      call.reject(err.message ?? 'Failed to open native desktop');
    }
  }

  private presentViewer(call: PluginCall): void {
    const sessionId = normalizeSessionId(call.getString('sessionId'));
    const entry = viewerSessions.get(sessionId);
    if (!entry || entry.ownerId !== this.instanceId) {
      call.reject('Viewer session not found');
      return;
    }
    this.presentSession(entry, false);
    call.resolve();
  }

  private sendViewer(call: PluginCall): void {
    const command = call.getString('command');
    if (!command || command.length === 0) {
      call.reject('Missing command payload');
      return;
    }
    const sessionId = normalizeSessionId(call.getString('sessionId'));
    const entry = viewerSessions.get(sessionId);
    if (!entry || entry.ownerId !== this.instanceId) {
      call.reject('Viewer session is no longer active in this window');
      return;
    }
    const uiEnvelope = parseViewerUiCommand(command);
    if (uiEnvelope !== null) {
      setSessionUiEnvelope(sessionId, uiEnvelope);
    }
    try {
      viewerSendCommand(sessionId, command);
      call.resolve();
    } catch (e) {
      const err = e as Error;
      call.reject(err.message ?? 'Failed to send viewer command');
    }
  }

  private closeViewer(call: PluginCall): void {
    const rawId = call.getString('sessionId');
    if (rawId && rawId.trim().length > 0) {
      const entry = viewerSessions.get(rawId.trim());
      if (entry && entry.ownerId === this.instanceId) {
        this.retireSession(entry);
      }
    } else {
      this.retireOwnedSessions();
    }
    call.resolve();
  }

  private portsCall(call: PluginCall): void {
    const request = call.getString('request');
    if (!request || request.length === 0) {
      call.reject('Missing port forwarding request');
      return;
    }
    if (this.host) {
      portsHostContext = this.host.getContext();
    }
    const meta = parsePortCommandMeta(request);
    const createGen = meta.op === 'create' && meta.peerId.length > 0 ? portsGeneration : -1;
    if (createGen >= 0) {
      inFlightPortCreates.set(meta.peerId, createGen);
    }
    try {
      if (!portsInitialized) {
        nativePortsInit((payload: string): void => {
          const errorPeerId = parsePortErrorPeerId(payload);
          if (errorPeerId !== null) {
            inFlightPortCreates.delete(errorPeerId);
            activePortPeers.delete(errorPeerId);
            livePlugins.forEach((plugin: DeskFleetBridgePlugin): void => {
              plugin.ownedPortPeers.delete(errorPeerId);
            });
            syncPortsContinuousKeepalive();
          }
          const obj = new JSObject().put('payload', payload);
          livePlugins.forEach((plugin: DeskFleetBridgePlugin): void => {
            plugin.notifyListeners('portsEvent', obj);
          });
        });
        portsInitialized = true;
      }
      const response: string = nativePortsCall(request);
      if (createGen >= 0) {
        const recordedGen = inFlightPortCreates.get(meta.peerId);
        inFlightPortCreates.delete(meta.peerId);
        if (recordedGen === portsGeneration && isPortCreateResponseSuccess(response)) {
          this.ownedPortPeers.add(meta.peerId);
          activePortPeers.add(meta.peerId);
          syncPortsContinuousKeepalive();
        }
      } else if (meta.op === 'close' && meta.peerId.length > 0) {
        inFlightPortCreates.delete(meta.peerId);
        this.ownedPortPeers.delete(meta.peerId);
        activePortPeers.delete(meta.peerId);
        syncPortsContinuousKeepalive();
      }
      call.resolve(new JSObject().put('response', response));
    } catch (e) {
      if (createGen >= 0) {
        inFlightPortCreates.delete(meta.peerId);
      }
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
    const targetUrl = call.getString('url');
    if (!targetUrl || (!targetUrl.toLowerCase().startsWith('https://') && !targetUrl.toLowerCase().startsWith('http://'))) {
      call.reject('Invalid external URL');
      return;
    }
    portsHostContext = host.getContext();
    if (isLoopbackWebUrl(targetUrl) && activePortPeers.size > 0) {
      syncPortsContinuousKeepalive();
      requestPortsSuspendDelay();
    }
    const ctx = host.getContext();
    const browsableWant: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: targetUrl,
    };
    ctx.startAbility(browsableWant)
      .then((): void => {
        call.resolve();
      })
      .catch((): void => {
        const fallbackWant: Want = {
          action: 'ohos.want.action.viewData',
          uri: targetUrl,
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

  private capturePage(call: PluginCall): void {
    const win = this.host?.getMainWindow() ?? null;
    if (!win) {
      call.resolve(new JSObject().put('pngBase64', null));
      return;
    }
    const cssX = call.getNumber('x');
    const cssY = call.getNumber('y');
    const cssWidth = call.getNumber('width');
    const cssHeight = call.getNumber('height');
    this.captureWindowPng(win, cssX, cssY, cssWidth, cssHeight)
      .then((pngBase64: string | null): void => {
        call.resolve(new JSObject().put('pngBase64', pngBase64));
      })
      .catch((): void => {
        call.resolve(new JSObject().put('pngBase64', null));
      });
  }

  private async captureWindowPng(
    win: window.Window,
    cssX: number | null,
    cssY: number | null,
    cssWidth: number | null,
    cssHeight: number | null,
  ): Promise<string | null> {
    let pixelMap: image.PixelMap | null = null;
    let packer: image.ImagePacker | null = null;
    try {
      pixelMap = await win.snapshot();
      const info = await pixelMap.getImageInfo();
      const imageWidth = info.size.width;
      const imageHeight = info.size.height;
      let density = 1;
      try {
        density = display.getDefaultDisplaySync().densityPixels;
      } catch {
        density = 1;
      }
      let originX = 0;
      let originY = 0;
      try {
        const props = win.getWindowProperties();
        if (
          props.drawableRect.width > 0 &&
          props.drawableRect.height > 0 &&
          props.drawableRect.left + props.drawableRect.width <= imageWidth &&
          props.drawableRect.top + props.drawableRect.height <= imageHeight
        ) {
          originX = props.drawableRect.left;
          originY = props.drawableRect.top;
        }
      } catch {
        originX = 0;
        originY = 0;
      }
      const region = clampPageCaptureCropRegion(
        cssX,
        cssY,
        cssWidth,
        cssHeight,
        density,
        originX,
        originY,
        imageWidth,
        imageHeight,
      );
      if (!region) {
        return null;
      }
      if (
        region.x > 0 ||
        region.y > 0 ||
        region.width < imageWidth ||
        region.height < imageHeight
      ) {
        const cropRegion: image.Region = {
          x: region.x,
          y: region.y,
          size: {
            width: region.width,
            height: region.height,
          },
        };
        await pixelMap.crop(cropRegion);
      }
      packer = image.createImagePacker();
      const packOptions: image.PackingOption = {
        format: 'image/png',
        quality: 100,
      };
      const data: ArrayBuffer = await packer.packing(pixelMap, packOptions);
      if (data.byteLength === 0) {
        return null;
      }
      const helper = new util.Base64Helper();
      return helper.encodeToStringSync(new Uint8Array(data));
    } finally {
      if (packer !== null) {
        try {
          await packer.release();
        } catch {
          // Ignore release error.
        }
      }
      if (pixelMap !== null) {
        try {
          await pixelMap.release();
        } catch {
          // Ignore release error.
        }
      }
    }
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
