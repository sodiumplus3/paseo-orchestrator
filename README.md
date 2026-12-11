# Paseo Orchestrator

> 非公式のプロジェクトです。Paseo の開発元とは関係ありません。

Paseo daemon 上のエージェントを無人で動かし続けるための、LLM に依存しない常駐プロセス（TypeScript、Node.js 22.18 以降）。
LLM の実行・会話・Heartbeat・Scheduler は Paseo が担い、Orchestrator は「あるべき稼働状態」と実際の状態を照合して、
必要なときだけ Paseo CLI を呼ぶ。ドメイン固有の処理は持たない（研究方針・プロンプト・知識は各プロジェクト側）。

| 層 | 役割 |
| --- | --- |
| Paseo daemon | エージェント実行、セッション、Heartbeat、Scheduler、エージェント間通信 |
| Orchestrator | モデル選択、利用枠、異常復旧、承認待ちの処理、稼働制御 |
| メインエージェント | 方針決定、委譲、自律ループの継続（役割名は設定で自由に決める） |
| サブエージェント | 調査・実装・レビューなど。Paseo 上の独立セッション |

## 使い方

```sh
npm ci --ignore-scripts && npm run check && npm test
alias orch='node /path/to/paseo-orchestrator/src/cli.ts'    # 既定で ./config.yaml。別ファイルは --config
orch validate        # 設定と、daemon のモデル・推論強度・モードとの整合を検査
orch start           # 常駐プロセスを起動（launchd などからは `serve` をフォアグラウンドで）
orch status [--project ID]
```

| コマンド | 動作 |
| --- | --- |
| `start [--project ID]` / `serve` | 常駐プロセスを起動。`--project` 指定でそのプロジェクトを running にする |
| `pause` / `resume [--project ID]` | 実行中のターンは終わらせ、以後の起動・送信を止める / 再開 |
| `stop [--project ID]` | 実行中のターンを中断して停止状態を保存 |
| `status` / `logs` | 稼働状態・ジョブ・セッション ID・使用中モデル / 直近ログ |
| `reload` | 設定とプロンプトを再検証して反映（結果は `status` の `reload`） |
| `shutdown` | 常駐プロセスを終了（セッションは止めない。止めるなら先に `stop`） |
| `delegate --project ID --role ROLE --key KEY --task-file PATH` | メインエージェントからの委譲。親は `PASEO_AGENT_ID` か `--parent` |
| `trigger --project ID --key KEY [--task-file PATH]` | `once` / `periodic` の単発実行。同じキーは同じジョブを返す |
| `retry --project ID --job ID` | 再試行上限に達したジョブを再開 |
| `notify --project ID` | 標準入力の JSON（key, severity, text）を通知キューへ |

状態とログは設定ファイルの隣の `.runtime/<設定ファイル名>/`（SQLite）。人間は Paseo アプリからメインセッションに直接指示する。
人間のメッセージで自律運転は止まらない。止めるのは `pause` / `stop` だけ。

## 設定

継承は **共通 `defaults` → プロジェクト `policy` → エージェント `policy`**。省略は上位を継承、配列（`models` など）は全体を置換。
未知のキー、存在しないモデル・推論強度・モードはエラーにし、黙って既定値に置き換えない。

```yaml
# config.yaml（共通）
reconcileSeconds: 30
defaults:
  idleSeconds: 300
  permissions: {default: deny}
  models:
    - {provider: claude, model: claude-opus-5-5, thinking: high, mode: auto, priority: 10}
    - {provider: codex, model: gpt-6.2-sol, thinking: high, mode: full-access, priority: 20}
projects:
  dexbot: ../dexbot/orchestrator/config.yaml
```

```yaml
# <project>/orchestrator/config.yaml
root: ..                 # プロジェクトの作業ディレクトリ（この設定ファイルからの相対）
enabled: true
entrypoint: coordinator
cadence: continuous      # continuous | once | periodic
maxWorkers: 3
agents:
  coordinator:
    prompt: prompts/coordinator.md          # 設定ファイルからの相対
    checkpoint: wiki/checkpoint.md          # root からの相対。{job} はジョブ ID
  reviewer:
    prompt: prompts/reviewer.md
    policy:
      models:
        - {provider: codex, model: gpt-6.2-sol, thinking: high, mode: full-access, priority: 10}
```

- `models`: `priority` の小さい順。任意で `quotaSource`（既定はプロバイダー名）と `quotaWindows`（既定 `[five_hour, weekly]`。
  モデル別枠は `weekly_model_fable` のように追加。`[]` で枠を見ない）。
- `quotaLimitPct`（既定 100）: いずれかの枠がこの使用率以上の候補は選ばない。
- `permissions.default`: `deny`（想定外の承認要求を即拒否して作業を続けさせる）か `wait`（人間に任せ、通知する）。
  承認を求めないモード（claude `auto`、codex `full-access` など）と組み合わせるのが無人運転の基本。
- cadence: `continuous` はターン終了後 `idleSeconds` 静かなら「続行」を送る。実行中のターンには何も送らない。
  `periodic` + `heartbeat: {cron, timezone}` は Paseo Heartbeat に定期起動を任せ、Orchestrator は続行を送らない。
  Heartbeat なしの `periodic` と `once` は `trigger` で起動する。
- `stallSeconds`: 実行中のまま更新が止まったターンを中断する秒数（既定 0 = 無効）。
- `notifications`（共通またはプロジェクト）: `{enabled, minimum: info|warning|critical, destinations: [{argv: [...]}]}`。
  通知 JSON を標準入力で渡してコマンドを実行する。永続キュー・重複排除・再試行つき。

## 動作

- **モデルの確実な適用**: 起動時に provider/model/thinking/mode を明示し、毎ターン前に `paseo inspect` で実際の値と照合。
  ずれていれば、そのセッションをアーカイブして正しい設定の新セッションに引き継ぐ。
- **利用上限**: `paseo usage` の枠で候補を選ぶ。ターン中に制限エラーの文面が出たらそのプロバイダーを冷却し（使用率 90% 以上の枠があればそのリセット時刻まで、なければ `retrySeconds`）、
  次の候補へ切替。全候補が不可なら待機し、枠の回復で自動再開。
  代替で動いているジョブは、優先候補の枠が戻れば次のターンの境目で優先候補へ戻る。古い・欠損・曖昧なレポートは「不明＝待機」と扱い、更新を要求する。
- **引き継ぎ**: 新セッションには役割プロンプト、前セッション ID、チェックポイントのパス、委譲タスクを渡す。
  会話履歴は移さないので、続きに必要なことはプロジェクトのチェックポイント／Wiki に書かせる。
- **復旧**: ジョブごとのラベルと送信マーカーで、再起動後に Paseo 側の実態を先に照合する。応答を失った起動・送信は
  証拠が見つかるまで再発行しない（重複実行の防止）。異常終了は指数バックオフで `maxAttempts` まで再試行。
  常駐プロセスの多重起動は SQLite の排他ロックで防ぐ。
- **名前**: セッションとその Paseo ワークスペースに「役割: タスクの 1 行目」（メインは「プロジェクト 役割」）の名前を付ける。
  切替で置き換えた旧セッションはワークスペースごとアーカイブする。
- **委譲**: `delegate` はキーで冪等。完了時に親セッションへ 1 行通知する。`maxWorkers` で同時数を制限。

## 検証状況（Paseo 0.20.3 / macOS、2026-12-11）

実 daemon で確認済み:
- provider/model/thinking/mode の指定どおりの起動（claude・codex）、`inspect` との照合
- 枠の使用率による候補選択（`quotaLimitPct: 80` で Claude 週次 84% を避け codex を選択）と、しきい値変更後の
  Claude への切替・旧セッションのアーカイブ・新セッションへの引き継ぎ
- `continuous` の続行送信、`pause` 中は送信ゼロ、`resume`、`stop`、`shutdown`
- 常駐プロセスを `kill -9` した後の再起動で、同じセッションを引き継ぎ重複起動なし
- 応答を取りこぼした起動の、ラベルによる回収
- `delegate` の冪等性、ワーカー完了と親への通知、`permissions.default: deny` による承認待ちの自動拒否
- dexbot の Coordinator 起動（claude-fable-5-2 / high / auto）

部分的に確認:
- 実際の利用上限到達からの切替。2026-12-11 に Codex の 5 時間枠で発生し、当時のコードは検知に失敗した
  （文面先頭の `[System Error]` と、長いターンで開始メッセージがログ末尾 60 件から外れる場合を想定していなかった）。
  修正後、冷却を手動で入れた状態で Claude への切替と引き継ぎは実機で通った。修正した検知が自力で拾うことは回帰テストのみ。

テスト用アダプターでのみ確認（実機未検証）:
- Claude 側の制限エラー文面の検知、全候補枯渇からの自動再開
- Paseo Heartbeat を使う `periodic`、`trigger`、`stallSeconds` による中断、`retry`
- 通知コマンドの実送信

## 既知の制約

- Paseo CLI の `permit ls` は要求の中身（コマンド本文）を返さないため、規則による自動「許可」はできない。自動でできるのは拒否と待機。
  許可範囲はモードで決める。
- 承認を拒否された Claude セッションで、モードが `default` から `auto` に変わる事象を 1 回観測した（原因未特定）。
  次ターン前の照合でセッションごと置き換わる。
- 制限エラーの検知は文面の正規表現。プロバイダーが文面を変えると、通常の失敗として再試行（バックオフ）になる。
- `paseo run` は起動ごとに Paseo のワークスペースを作る。
- 接続先・プロジェクトの root / cadence / entrypoint / heartbeat の変更は `reload` では反映しない。停止して、状態ディレクトリを分ける。
- タスク本文は復旧用に状態 DB へ保存する。秘密情報を入れない。
