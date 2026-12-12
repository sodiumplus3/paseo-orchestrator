# Paseo Orchestrator

[English](README.md) | 日本語

> 非公式のプロジェクトです。Paseo の開発元とは関係ありません。

[Paseo](https://paseo.sh) 上のエージェントを無人で動かし続けるための、小さな常駐プロセスです。LLM は含みません。
セッションを実行するのは Paseo で、Orchestrator は「正しいセッションが、正しいモデルで存在していること」を保ち、
利用上限・異常終了・通信切断で止まったときに元へ戻します。

ドメインの知識は持ちません。研究方針、プロンプト、知識はプロジェクト側に置きます。

![誰が何を担うか：人間、Paseo daemon、Orchestrator、プロジェクトのリポジトリ](docs/img/architecture.ja.svg)

## できること

- **設定したモデルを適用し、照合する。** プロバイダー、モデル、推論強度、権限モードを起動時に指定し、毎ターンの前に
  Paseo が報告する実際の値と比べます。ずれたセッションは置き換えます。
- **利用上限と付き合う。** 候補を上から順に試します。利用枠が満杯のモデルは飛ばし、全候補が尽きたら待機して、
  枠が戻れば自動で再開します。
- **復旧する。** 異常終了したターンは間隔を空けて再試行します。応答を失った起動やメッセージは、送り直す前に
  Paseo 側を確認するので、同じ作業が二重に始まりません。
- **承認要求をポリシーで処理する。** 無人のエージェントが人を待って止まることを防ぎます。
- **委譲された作業を動かす。** メインエージェントが役割とタスクを指定すると、Orchestrator がセッションを起動し、
  同じポリシーを適用して、終わったらメインエージェントに知らせます。
- **邪魔をしない。** 正常に実行中のターンには割り込みも追加指示もしません。人間はメインエージェントに直接話しかけます。
  それで自律運転が止まることはありません。止めるのは `pause` と `stop` だけです。

## はじめかた

Node.js 22.18 以降と、`PATH` 上の `paseo` CLI が必要です。

```sh
git clone git@github.com:sodiumplus3/paseo-orchestrator.git && cd paseo-orchestrator
npm ci --ignore-scripts
npm run check && npm test

alias orch='node /path/to/paseo-orchestrator/src/cli.ts'   # 既定で ./config.yaml。別ファイルは --config
orch validate     # 設定を、daemon が実際に持つモデル・推論強度・モードと照合
orch start        # 常駐プロセスを起動（launchd / systemd からは `serve`）
orch status
```

プロジェクトは、共通設定からプロジェクト側の設定ファイルを指して追加します。

```yaml
# config.yaml（共通）
reconcileSeconds: 30

providers:                 # プロバイダーごとの既定モード
  claude:      { mode: auto }
  codex:       { mode: auto-review }

defaults:
  thinking: high
  idleSeconds: 300
  permissions: { default: deny }
  models:
    - claude/claude-opus-5-5
    - codex/gpt-6.2-sol

projects:
  myproject: ../myproject/orchestrator/config.yaml
```

```yaml
# myproject/orchestrator/config.yaml
root: ..                   # プロジェクトの作業ディレクトリ（このファイルからの相対）
enabled: true
entrypoint: coordinator    # メインエージェント
cadence: continuous        # continuous | once | periodic
maxWorkers: 3

agents:
  coordinator:
    prompt: prompts/coordinator.md      # このファイルからの相対
    checkpoint: wiki/checkpoint.md      # root からの相対。{job} はジョブ ID に展開
    models:                             # フォールバック順（上から）
      - claude/claude-fable-5-2
      - claude/claude-opus-5-5
      - codex/gpt-6.2-sol
  reviewer:
    prompt: prompts/reviewer.md
    checkpoint: wiki/jobs/{job}.md
```

役割名は自由です。「coordinator」「worker」「reviewer」といった名前は Orchestrator に組み込まれていません。

## コマンド

| コマンド | 動作 |
| --- | --- |
| `start [--project ID]` / `serve` | 常駐プロセスを起動。`--project` を付けると、そのプロジェクトを running にする |
| `pause` / `resume [--project ID]` | 実行中のターンは終わらせ、以後は何も送らない / 再開 |
| `stop [--project ID]` | 実行中のターンを中断し、停止状態を保つ |
| `status [--project ID]` | あるべき状態と実際の状態、ジョブ、セッション ID、使用中のモデル |
| `logs` | Orchestrator の直近ログ |
| `validate` | 設定を検査し、エージェントごとの実効設定を表示 |
| `reload` | 設定とプロンプトを読み直す（結果は `status` の `reload`） |
| `shutdown` | 常駐プロセスを終了。セッションは動き続ける（止めるなら先に `stop`） |
| `delegate --project ID --role ROLE --key KEY --task-file PATH` | メインエージェントが呼ぶ。親は `PASEO_AGENT_ID` か `--parent` |
| `trigger --project ID --key KEY [--task-file PATH]` | `once` / `periodic` の 1 回実行。同じキーは同じジョブを返す |
| `retry --project ID --job ID` | 再試行上限に達したジョブを再開 |
| `notify --project ID` | 標準入力の JSON（`key`、`severity`、`text`）を通知キューへ |

状態とログは、設定ファイルの隣の `.runtime/<設定ファイル名>/` に置かれます。

## しくみ

`reconcileSeconds` ごとに各ジョブを見て回り、「あるべき状態」と Paseo が報告する状態に差があるところだけ動きます。

![照合 1 回の 5 ステップ](docs/img/reconcile.ja.svg)

### 利用上限

![1 つのジョブが 3 つの候補を切り替え、上位へ戻るまでのタイムライン](docs/img/fallback.ja.svg)

- ターンの前に、`paseo usage` の利用枠レポートで使える候補を決めます。いずれかの枠が `quotaLimitPct` 以上のモデルは飛ばします。
  レポートが無い・古い・曖昧な場合は「不明」と扱い、更新を要求しながらそのモデルは待たせます。
- ターンの途中で上限エラーが出たら、同じ利用枠を使うモデルを `retrySeconds` の間だけ候補から外し、次の候補が新しいセッションで引き継ぎます。
- 使える候補がなければジョブは待機します。候補が戻るまで何も送りません。
- 代替で動いているジョブは、上位の候補の枠が戻り、`switchBackSeconds` が過ぎていれば、ターンの境目で上位へ戻ります。
  短い回復のたびに会話が作り直されるのを避けるためです。

### セッション間の引き継ぎ

置き換えのセッションには、役割プロンプト、前のセッションの ID、チェックポイントのパス、委譲タスクが渡されます。
会話履歴は移しません。次のセッションに必要なことは、プロジェクトのチェックポイントや Wiki に書いておく必要があります。
エージェントには、作業の途中で書き残すよう指示してください。

### 復旧と重複防止

- 起動にはラベル、メッセージにはマーカーを付けます。再起動後は、何かを決める前に、それを手がかりに Paseo 上の自分のセッションを探します。
- 応答が返らなかった起動やメッセージは、実行されなかったことを Paseo で確認できるまで繰り返しません。
- 失敗したターンは、指数的に間隔を空けて `maxAttempts` まで再試行します。上限に達するとジョブを止めて通知します。
- 同じ状態ディレクトリで 2 つ目の Orchestrator は起動できません（SQLite の排他ロック）。

### 委譲と命名

`delegate` はキーで冪等で、`maxWorkers` で同時数を制限します。委譲したターンが終わると、親セッションに結果のパスを添えた
1 行のメッセージが届きます。セッションとその Paseo ワークスペースには「役割: タスクの 1 行目」（メインは「プロジェクト 役割」）
の名前を付けます。切替で置き換えたセッションは、ワークスペースごとアーカイブします。

## 設定リファレンス

設定は **共通の `defaults` → プロジェクトの `policy` → エージェントの `policy`** の順に継承します。省略したキーは上位を継承し、
配列は全体を置き換えます。未知のキーや、daemon に存在しないモデル・推論強度・モードはエラーです。黙って既定値に置き換えることはありません。

**モデル。** 1 項目は `provider/model` の文字列か、個別の設定が要るときはマップで書きます。

```yaml
models:
  - claude/claude-opus-5-5
  - { model: codex/gpt-6.2-sol, thinking: medium, mode: full-access, quotaWindows: [five_hour, weekly] }
```

並び順が優先順です。`thinking` と `mode` は、項目 → `providers.<id>` → ポリシーの順に決まります。確認する利用枠は、
プロバイダーの標準のもの（`five_hour` と `weekly`。`weekly_model_fable` のようなモデル別の枠がある場合は追加）が既定です。
`quotaWindows: []` で、その項目の枠の確認を無効にできます。

| キー | 既定 | 意味 |
| --- | --- | --- |
| `reconcileSeconds` | 30 | 照合の間隔 |
| `quotaMaxAgeSeconds` | 900 | これより古い利用枠レポートは「不明」 |
| `providers.<id>.mode` / `.thinking` / `.quotaSource` | – | プロバイダーごとの既定。プロジェクトで上書き可 |
| `thinking`、`mode` | – | モデル項目に対する、ポリシー側の既定 |
| `idleSeconds` | 90 | `continuous`：ターン終了後、「続行」を送るまでの静止時間 |
| `retrySeconds` | 900 | 失敗後の再試行間隔の基準。上限エラー後にモデルを外しておく時間 |
| `switchBackSeconds` | 0 | 代替で正常に動いている間、上位へ戻るまでの最短時間 |
| `maxAttempts` | 3 | 連続して失敗できる回数。超えるとジョブを止める |
| `stallSeconds` | 0 | 実行中のまま更新がないターンを中断する秒数（0 = しない） |
| `quotaLimitPct` | 100 | 利用枠がこの割合以上のモデルを飛ばす |
| `permissions.default` | `deny` | `deny` は想定外の要求を即拒否。`wait` は人に任せて通知する |
| `maxWorkers` | 4 | 同時に動かす委譲ジョブの数（プロジェクト） |
| `heartbeat` | – | `periodic` と併用する `{cron, timezone}`。Paseo の Heartbeat がセッションを起こす |
| `notifications` | 無効 | `{enabled, minimum, destinations: [{argv: [...]}]}`。共通またはプロジェクト |

**実行方式。** `continuous` はメインエージェントを動かし続けます。ターンが終わって `idleSeconds` 静かなら「続行」を送ります。
委譲ジョブの完了はすぐメインエージェントに通知されるので、`idleSeconds` が決めるのは「進行中の作業がないエージェントを
どれだけの頻度で起こすか」です。起こすたびに 1 ターン分の利用枠を使います。`periodic` に `heartbeat` を付けると、
定期起動を Paseo に任せ、Orchestrator からは何も送りません。`heartbeat` なしの `periodic` と `once` は `trigger` で動かします。

**権限。** 承認を求めないモード（Claude の `auto`、Codex の `auto-review` や `full-access`）を選び、`permissions.default: deny`
を最後の受け皿にします。それでも出てきた要求は拒否され、エージェントは作業を続けます。

**通知。** 宛先はコマンドで、通知は標準入力の JSON として渡されます。配送はキューに積まれ、キーで重複を除き、再試行されます。
重要度は、自動で処理されたもの（上限到達、モデル切替、再試行）が `info`、人が見たほうがよいものが `warning`、
誰かが動くまでジョブが進まないものが `critical` です。`minimum: warning` にすれば、連絡が来るのは人の手が要るときだけです。

## サービスとして動かす

macOS では `~/Library/LaunchAgents/com.paseo-orchestrator.plist` を置きます。

```xml
<plist version="1.0"><dict>
  <key>Label</key><string>com.paseo-orchestrator</string>
  <key>ProgramArguments</key><array>
    <string>/path/to/node</string><string>/path/to/paseo-orchestrator/src/cli.ts</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/path/with/paseo:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
```

サービスは自動で再起動するので、`shutdown` は「新しいコードを読み込んで再起動」としても使えます。

## 検証状況

実際の daemon（Paseo 0.20.3、macOS）で確認したもの（2026 年 12 月）:

- Claude と Codex で、指定どおりのプロバイダー・モデル・推論強度・モードでの起動と、`paseo inspect` との照合
- 利用枠による候補選択、別プロバイダーへの切替、旧セッションのアーカイブ、引き継ぎ
- ターン途中での実際の上限到達（Codex）と、その後の切替
- 全候補の枯渇、待機、枠のリセット後の自動再開
- 代替から優先モデルへの復帰
- `continuous` の続行送信、`pause` 中は送信なし、`resume`、`stop`、`shutdown`
- `kill -9` 後の再起動で、同じセッションを引き継ぎ、二重起動なし
- 応答を失った起動の回収
- `delegate` の冪等性、親への完了通知、承認要求の自動拒否
- コマンド宛先への通知の配送

テスト用アダプターでのみ確認したもの:

- Claude と Antigravity の上限エラー文面の検知
- Paseo Heartbeat を使う `periodic`、`trigger`、`stallSeconds`、`retry`

## 既知の制約

- **委譲ジョブは 1 ターンです。** ワーカーが、裏で動かした処理の終了を待たずにターンを終えると、ジョブは完了と記録されます。
  ワーカーには、ターンの中で作業を終えさせてください。
- **自動での「許可」はできません。** `paseo permit ls` が要求の中身を返さないため、ポリシーでできるのは拒否と待機だけです。
  エージェントに何を許すかはモードで決めます。
- **上限エラーは文面で検知します。** プロバイダーが文言を変えると、通常の失敗として扱われ、間隔を空けて再試行されます。
- **ペース配分はしません。** エージェントが使うだけ利用枠を使います。週次の枠をもたせたい場合は、`maxWorkers` や
  `quotaLimitPct` を下げるか、`idleSeconds` を上げてください。
- 承認要求を拒否された Claude のセッションで、モードが `default` から `auto` に変わる事象を 1 回観測しました。
  次のターン前の照合で、そのセッションは置き換えられます。
- `paseo run` は、起動のたびに Paseo のワークスペースを作ります。
- 接続先や、プロジェクトの `root`・`cadence`・`entrypoint`・`heartbeat` の変更は、`reload` では反映されません。
  停止して、新しい状態ディレクトリを使ってください。
- タスクの本文は、復旧のために状態データベースへ保存されます。秘密情報を入れないでください。

## 図

画像は生成物です。`node docs/build-diagrams.ts` で、`docs/img/*.svg` が英語と日本語で書き出されます。
