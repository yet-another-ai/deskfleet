import { AbilityConstant, common, Want } from '@kit.AbilityKit';
import { systemShare } from '@kit.ShareKit';
import { ohosFileSystem } from './OhosFileSystem';
import {
  IncomingShareRecordInput,
  isShareWantAction,
  SHARE_INBOX_DIR_NAME,
  shouldHandleShareLaunchReason,
  StagedShareFile,
  stageShareRecords,
} from './ShareInbox';

export interface ShareReceivedSink {
  emitShareReceived(files: Array<StagedShareFile>): void;
}

export function isIncomingShareWant(want: Want, launchParam: AbilityConstant.LaunchParam): boolean {
  if (!isShareWantAction(want.action)) {
    return false;
  }
  return shouldHandleShareLaunchReason(
    launchParam.launchReason,
    AbilityConstant.LaunchReason.APP_RECOVERY,
    AbilityConstant.LaunchReason.CONTINUATION,
  );
}

export function handleIncomingShareWant(
  context: common.UIAbilityContext,
  want: Want,
  sink: ShareReceivedSink,
): void {
  const inboxRoot = `${context.cacheDir}/${SHARE_INBOX_DIR_NAME}`;
  systemShare.getSharedData(want)
    .then(async (data: systemShare.SharedData): Promise<void> => {
      const records = data.getRecords();
      const inputs: Array<IncomingShareRecordInput> = [];
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        const uri = record.uri ?? '';
        if (uri.length === 0) {
          continue;
        }
        inputs.push({
          uri,
          title: record.title ?? null,
          utd: record.utd ?? null,
        });
      }
      if (inputs.length === 0) {
        return;
      }
      const staged = await stageShareRecords(inputs, inboxRoot, ohosFileSystem);
      if (staged !== null && staged.files.length > 0) {
        sink.emitShareReceived(staged.files);
      }
    })
    .catch((): void => {
      // Ignore invalid, expired, or non-share Wants without crashing the ability.
    });
}
