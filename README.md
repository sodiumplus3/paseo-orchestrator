# Paseo Orchestrator

Paseo daemon上のエージェントを監視・制御するTypeScript常駐プロセス。LLMの呼び出し、会話、HeartbeatとSchedulerはPaseoが担う。Orchestratorは設定・稼働状態・利用枠を照合し、必要なときにのみPaseo CLIを呼ぶ。Node.js 22.18以降とPaseo CLIを使用する。macOSのPaseo 0.19.1のCLIを基準にしている。

## 起動と操作

```sh
npm ci --ignore-scripts
npm run check
npm test
node src/cli.ts --config /path/to/config.yaml validate
node src/cli.ts --config /path/to/config.yaml start
node src/cli.ts --config /path/to/config.yaml status
```

| コマンド | 動作 |
| --- | --- |
| `start [--project ID]` | 常駐プロセスを起動。プロジェクト指定時は稼働も指示 |
| `serve` | フォアグラウンドで常駐。サービス管理者からの起動やログ収集向け |
| `pause [--project ID]` | 実行中のターンが終わるのを待ち、以後の起動・送信を止める |
| `resume [--project ID]` | 稼働を再開 |
| `stop [--project ID]` | 管理中の実行を中断し、停止状態を保存。監視プロジェクトではポーリングを停止 |
| `status [--project ID]` / `logs` | 稼働状態、ジョブ、直近ログを確認 |
| `reload` | 設定を再検証し、適用結果を `status` に出す |
| `shutdown` | 常駐プロセスを終了。管理対象も止める場合は先に `stop` を実行し照合を確認 |
| `trigger --project ID --key KEY` | 外部イベントによる単発実行。Heartbeatを使用する設定ではPaseoが起動 |
| `delegate --project ID --role ROLE --key KEY --task-file PATH` | 管理中のセッションから作業を委譲。親IDは `PASEO_AGENT_ID` または `--parent` |
| `retry --project ID --job ID` | 再試行上限に達したジョブのカウンタを解除 |
| `notify --project ID` | 標準入力のJSON通知を永続キューに登録し、配信を試みる。常駐プロセスは不要 |

設定ファイルごとに同じディレクトリの `.runtime/<設定ファイル名>/` に状態とログを置く。再起動後も同じファイルを使う。1プロジェクトを1構成で管理する。OS起動時の自動起動が必要な場合は既存のサービス管理者に `serve` を登録する。設定と状態ディレクトリには操作者と同等に信頼できるローカルユーザーだけがアクセスする。タスク本文は復旧用に保存するため、秘密情報を含めない。

## 設定例

共通設定の `projects` は、設定ファイルからの相対パスでプロジェクトを登録する。既定の `config.yaml` には登録済みプロジェクトがない。例として `projects: {example: projects/example/project.yaml}` を指定する。

```yaml
# projects/example/project.yaml
kind: managed
root: .
enabled: false
entrypoint: coordinator
cadence: continuous
maxWorkers: 2
agents:
  coordinator:
    prompt: prompts/coordinator.md
    checkpoint: wiki/next.md
  reviewer:
    prompt: prompts/reviewer.md
    checkpoint: wiki/review-{job}.md
    policy:
      models:
        - provider: codex
          model: gpt-6.2-sol
          thinking: high
          mode: auto
          priority: 10
```

`prompt` はプロジェクト設定ファイルから、`checkpoint` はプロジェクトルートからの相対パス。役割名は設定で定義する。共通 `defaults` → プロジェクト `policy` → エージェント `policy` の順に継承し、配列は全体を置き換える。候補は小さい `priority` から選び、使用中の候補に空きがある間はセッションを維持する。プロバイダー別のモードIDとdaemonのモデル一覧・推論強度を検査する。使用不能なプロバイダーのカタログ検査は利用可能になるまで保留する。

- `continuous` は実行中のターンに指示せず、アイドル状態が `idleSeconds` 続いた時に再開する。管理対象の同一セッションに別のHeartbeatを設定すると、送信元が複数になる。
- `once` は起動時に一度実行し、終了後は待機する。追加実行は `trigger` で要求できる。
- `periodic` に `heartbeat: {cron: "0 * * * *", timezone: Asia/Tokyo}` を設定すると、最初のターン後にPaseo Heartbeatが同じセッションを起動する。Orchestratorはこのモードで定期的な続行メッセージを送らない。一時停止や候補の切替で所有するHeartbeatを解除する。Heartbeatを省略すると、外部Schedulerから安定したキー付きの `trigger` を受け付ける。重複キーは同じジョブを返し、実行中の重複トリガーは拒否する。
- `observe` は既存の `labels`、Paseo Schedulerの `schedules`、アカウントの `quotaSources` を監視する。既存ドライバーを使うプロジェクトでは、`admission` で利用枠の判定をローカルファイルに発行できる。`admission.runner` に実行ファイルと引数を配列で指定すると、枠に空きがある場合に保護された入口を定期実行する。入口は実際の上限と排他を強制する。

モデルごとに `quotaSource` と `quotaWindows` を設定できる。既定は同じプロバイダーの `five_hour` と `weekly`。追加のモデル別枠はウィンドウIDを配列に含める。レポート欠損・期限切れ・アカウントの曖昧さは待機扱い。全候補の枠が尽きた場合は最新のレポートで再評価し、利用可能になった時点で再開する。CLIに出る一部の制限エラーはプロバイダー単位で一時停止する。

## 保護ゲートと通知

管理プロジェクトに `gateway: [プログラム, 引数, ...]` を指定すると、作成・継続をそのコマンドに委ねる。JSONは標準入力で渡し、`operation` は `probe`、`create`、`send` のいずれか。終了コード0は受理、75は実行前の待機、ほかは受理不明。プロジェクトのガードが安全検査と利用上限を強制する。ゲート付きプロジェクトの継続はOrchestratorが行う。

`notifications` は共通設定からプロジェクトごとに上書きできる。 `enabled`、`minimum`（`info`、`warning`、`critical`）、`retrySeconds`、`maxAttempts`、`destinations` を指定する。LINE宛先は `{type: line, argv: [...]}` として既存送信コマンドに委ねる。コマンドには通知の `key`、`text`、`severity` と任意の `card` を渡す。配送状態はローカルSQLiteに永続化され、同じ宛先とキーの配信を抑制する。宛先側の受理とプロセスの異常終了が重なった場合、再配信されることがある。 `healthProbe` を設定すると、プロジェクト固有の状態を同じ形式の通知配列として取り込める。

## 復旧と制約

- 起動ラベル、送信マーカー、SQLiteの排他ロックを使い、再起動後は先にPaseo側の実行を照合する。CLIの応答を失い、daemon側にも起動・送信の証拠が見つからない場合は、二重実行を避けるため保留する。
- モデル切替では新セッションに前のPaseoセッションID、プロジェクトのチェックポイント、委譲タスクを渡す。検索・実装・レビューの結果はプロジェクト側に保存する。生の会話履歴は自動で移送しない。
- 承認ポリシーの既定は `deny`。人間の応答を待つ場合は `permissions.default: wait`。完全なリクエスト本文を返すアダプターでは `permissions.rules` の `request` に完全一致した場合に限り `decision: allow` を適用できる。Paseo 0.19.1のCLIはID・ツール名・説明しか返さないため、このアダプターで自動適用できるのは拒否と待機。モードでプロバイダーに委ねる権限はPaseo側の設定を確認する。
- 委譲セッションと親ジョブの関係は `status` に表示する。Paseo上では個別に開けるセッションとなる。親子UIへの登録や自動完了通知は現在のCLIアダプターの対象外。
- 停滞検知 `stallSeconds` は既定で無効。更新時刻が閾値を過ぎたら中断するため、長時間のツール処理がある役割では実作業を考慮して設定する。Paseoの人間からのメッセージだけで希望状態は変わらない。
- HeartbeatはPaseo daemonに保存される。Orchestratorが落ちても有効なHeartbeatはPaseo側で続く。復旧時は所有名で再照合する。再読込ではポリシーやプロンプトを更新できる。接続先、プロジェクトルート、稼働方式、Heartbeat構成の変更は別の設定・状態ディレクトリを用意し、旧構成を停止して行う。
- 実daemonで検証したのは、プロバイダー・モデル・利用枠と既存セッション・スケジュールの参照、dexbotの読み取り監視。新規LLMターン、承認応答、Heartbeatの作成・削除、制限到達後の実復旧はテスト用Paseoアダプターで検証した。
