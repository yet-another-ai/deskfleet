# CLI と設定

DeskFleet の設定は、`deskfleet-daemon` CLI、JSON 設定ファイルの直接編集、またはリポジトリ内の `.deskfleet/config.json` によるプロジェクト上書きで管理できます。

## 設定ファイルの場所

| スコープ | パス | 備考 |
| --- | --- | --- |
| **ホスト（スタンドアロン daemon）** | `~/.deskfleet/config.json` | `DESKFLEET_DAEMON_DIRECTORY` で daemon ディレクトリを変更できます。 |
| **ホスト（デスクトップアプリ）** | `<userData>/daemon/config.json` | Electron メインプロセス内のローカル daemon が使用します。 |
| **プロジェクト上書き** | `<repo>/.deskfleet/config.json` | 作業ディレクトリから上位へ探索されます（`.deskfleet/config.json` または `.git` で停止）。 |

### ホスト `config.json` の例

必要なキーだけを記述できます。省略したキーにはデフォルト値が適用されます：

```json
{
  "remoteAgents": {
    "allowPortForwarding": true
  },
  "worktrees": {
    "branchNaming": "semantic",
    "cleanup": {
      "archived": true,
      "inactiveDays": 14,
      "keepLocalChanges": "uncommitted"
    }
  },
  "terminal": {
    "defaultShell": "/bin/zsh"
  }
}
```

旧バージョンの分割ファイル（`remote-agent-settings.json`、`worktree-preferences.json`、`worktree-settings.json`、`terminal-settings.json`）もフォールバックとして透過的に読み込まれ、次回書き込み時に元のファイルを削除せず安全に `config.json` へ統合されます。チームごとの認証情報や登録カタログ（`central.json`、`agent-providers.json`、`mcp-servers.json`）は引き続き各チーム登録ディレクトリに分離保存されます。

## プロジェクト上書き（`.deskfleet/config.json`）

リポジトリでは `<repo>/.deskfleet/config.json` に安全なワークツリー設定を上書きできます：

```json
{
  "worktrees": {
    "branchNaming": "session",
    "cleanup": {
      "archived": true,
      "inactiveDays": 7,
      "removableArtifacts": ["target", "node_modules", "dist"]
    }
  }
}
```

CLI と実行中の daemon（ブランチ命名、アーカイブ時のクリーンアップ、保護ワークツリーの成果物クリーンアップ、バックグラウンド自動クリーンアップ）の双方がホスト設定にマージして適用します。

ローカル変更保護（`worktrees.cleanup.keepLocalChanges`）により生成ワークツリーを保持してアーカイブする際、DeskFleet は `worktrees.cleanup.removableArtifacts` に明示的に指定されたリポジトリ内の相対パスのみを削除します。`.gitignore` は削除許可として扱われず、シンボリックリンクや未コミットの tracked 変更を含むパスはスキップされ、ディレクトリセッション（Directory Session）のソースディレクトリには一切触れません。

リポジトリによる権限昇格やローカル変更保護の弱体化を防ぐため、`.deskfleet/config.json` では `projectOverride: true` のキー**のみ**が許可されます。以下のキーは常に拒否されます：

- `remoteAgents.*`
- `worktrees.root`
- `worktrees.cleanup.keepLocalChanges`
- `terminal.defaultShell`
- 登録コレクション（`agentProviders`、`mcpServers`）および未定義キー

## Settings CLI

### 設定一覧とメタデータの確認（`list`）

`settings list` はローカル設定ファイルを読み込まずに、各設定の `key`、`scope`、`kind`、`description`、`defaultValue`、`cliWritable`、`remoteWritable`、`projectOverride` を出力します：

```sh
deskfleet-daemon settings list
deskfleet-daemon settings list worktrees.cleanup
deskfleet-daemon settings list agentProviders
```

### 取得・変更・リセット（`get`、`set`、`reset`）

`git config` と同様に、デフォルトでは**現在のプロジェクト**を対象とし、`--global`（`-g`）指定でホスト全体の設定を操作します：

```sh
# 有効な設定を取得（ホスト + 所属リポジトリの .deskfleet/config.json）
deskfleet-daemon settings get
deskfleet-daemon settings get worktrees.branchNaming

# <repo>/.deskfleet/config.json のプロジェクト上書きを変更・解除
deskfleet-daemon settings set worktrees.branchNaming session
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts target,node_modules
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts '["target","dist"]'
deskfleet-daemon settings reset worktrees.branchNaming

# ~/.deskfleet/config.json のホスト設定を取得・変更・リセット
deskfleet-daemon settings get terminal.defaultShell --global
deskfleet-daemon settings set remoteAgents.allowPortForwarding true --global
deskfleet-daemon settings set worktrees.cleanup.inactiveDays 14 --global
deskfleet-daemon settings reset worktrees.cleanup --global
```

ホスト専用キーを `--global` なしで `set` / `reset` しようとするとエラーとなり、`--global` の使用を案内します。

### リモート登録設定（`agentProviders`、`mcpServers`）

> [!NOTE]
> 対話型の CLI ログイン（`login`）は今後のリリースで追加予定です。現在、リモート登録設定コマンドはバックエンドの Bearer トークンを保持するスクリプト・自動化向けです。

チーム＋マシン単位の登録設定を管理するには、`--team-id` と `--machine-id` の**両方**を指定し、環境変数 `DESKFLEET_SERVER_URL` と `DESKFLEET_API_TOKEN` を設定します。`create` と `set` は標準入力から JSON オブジェクトを受け取ります：

```sh
export DESKFLEET_SERVER_URL="https://backend.example"
export DESKFLEET_API_TOKEN="your-api-token"

deskfleet-daemon settings get agentProviders --team-id "$TEAM" --machine-id "$MACHINE"
deskfleet-daemon settings create agentProviders --team-id "$TEAM" --machine-id "$MACHINE" < provider.json
deskfleet-daemon settings set agentProviders "$ID" --team-id "$TEAM" --machine-id "$MACHINE" < changes.json
deskfleet-daemon settings remove mcpServers "$ID" --team-id "$TEAM" --machine-id "$MACHINE"
```

環境変数・ヘッダー・認証情報の漏洩を防ぐため、出力は `{ "id", "name" }` の要約のみ返します。

## その他の `deskfleet-daemon` コマンド

```sh
deskfleet-daemon status
deskfleet-daemon prepare-enrollment --server-url https://backend.example --team-id "$TEAM"
deskfleet-daemon enroll --server-url https://backend.example < machine-credentials.json
deskfleet-daemon agent codex --check
```
