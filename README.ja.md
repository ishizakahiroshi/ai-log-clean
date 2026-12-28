# ai-log-clean

> **ステータス: 開発初期（0.1 未満）。** API・既定値は予告なく変わります。まず `--dry-run` で試してください。

各 AI コーディング CLI（Claude Code / Codex CLI / GitHub Copilot CLI / Cursor Agent / opencode / Grok / Antigravity CLI (`agy`)）が貯め続けるセッションログを、**指定日数より古いものを日次で自動掃除**するクロスプラットフォーム CLI。

これらの CLI は会話の正本ファイル（resume 用の rollout / session ファイル）をホームディレクトリに書き残しますが、**多くは自動掃除を持たず無期限保持**になっています。数ヶ月使うと GB 単位で貯まります。`ai-log-clean` は 1 日 1 回、対応 provider のセッションディレクトリを巡回して既定 60 日より古いものを **アーカイブ**します（実削除は `--delete` 明示時のみ）。

English: [README.md](./README.md)

## クイックスタート

このパッケージはインストール不要。GitHub から直接実行できます。

動作環境: Node.js 22 以上（同梱の `npx` を使います。スケジュール実行も `npx` 経由です）。

```sh
# 試す（何も壊さない）
npx -y github:ishizakahiroshi/ai-log-clean --dry-run

# bun 派の場合（bunx は GitHub spec のキャッシュが強めなので、
# 新版が来ないなと感じたら下記「配布モデル」を参照）
bunx github:ishizakahiroshi/ai-log-clean --dry-run

# 各 provider の現在の容量・最古ファイルを見る
npx -y github:ishizakahiroshi/ai-log-clean list

# 日次 12:00・retention 60 日でセットアップ
npx -y github:ishizakahiroshi/ai-log-clean install --at 12:00 --retention-days 60

# 一時停止（設定は残す）／ 再開
npx -y github:ishizakahiroshi/ai-log-clean disable
npx -y github:ishizakahiroshi/ai-log-clean enable

# 自己診断（Node / npx / スケジュール / config / providers）
npx -y github:ishizakahiroshi/ai-log-clean doctor

# 完全に止める（--purge は ~/.ai-log-clean の設定・ログと、
# quarantine に残っているファイル、戻したログの一覧も全部消す）
npx -y github:ishizakahiroshi/ai-log-clean uninstall
npx -y github:ishizakahiroshi/ai-log-clean uninstall --purge
```

推奨は `npx -y`。npx は毎回 GitHub HEAD を見に行くので、`main` への push が次回起動から即反映されます。`-y` は「ダウンロードして実行しますか?」プロンプトをスキップする指定で、スケジューラから呼ばれる時に重要です。

`install` は OS を自動判定し、ユーザースコープでスケジュール登録します（`sudo` / UAC 不要）:

- **Windows** — Task Scheduler に登録。同梱の `run-hidden.vbs` を `wscript.exe` 経由で呼ぶので、12:00 に黒い窓が一瞬出ません。
- **macOS** — `~/Library/LaunchAgents/` 配下に LaunchAgent plist を配置し `launchctl` で起動。
- **Linux** — `systemd --user` の timer + service ユニットで登録。

## 対応 provider

| Provider | セッションファイル | ネイティブ retention | ai-log-clean の挙動 |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects/<encoded-cwd>/*.jsonl` | あり（`cleanupPeriodDays`・既定 30 日） | 本体に任せる。`install` 時に「`cleanupPeriodDays` を選んだ retention に揃えますか？」と Y/N 確認だけ行う。`settings.json` を勝手に書き換えない（`--yes` で非対話化）。 |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | なし（[openai/codex#6015](https://github.com/openai/codex/issues/6015)） | mtime ベースで archive（または `--delete` で削除）。空になった日付ディレクトリはそのまま残す（微小・Codex が新しい日を書くときに自然に再利用）。 |
| GitHub Copilot CLI | `~/.copilot/logs/process-*.log`, `~/.copilot/session-state/<uuid>/` | なし | logs はファイル単位、session-state はセッションディレクトリ単位。 |
| Cursor Agent | `~/.cursor/chats/<hash>/<uuid>/` | なし | セッションディレクトリ単位（2 段ネスト）。空になった親 hash ディレクトリはそのまま残す。 |
| opencode | `$XDG_DATA_HOME/opencode/log/*.log`, `.../storage/session_diff/*.json` | なし | ファイル単位。XDG パスは OS 別に解決（Linux `~/.local/share/`、macOS `~/Library/Application Support/`、Windows `%APPDATA%`）。 |
| Grok | `~/.grok/sessions/<encoded>/<uuid>/` | なし | セッションディレクトリ単位。`~/.grok/logs/unified.jsonl` は append-only なので **対象外**（部分削除すると整合性が壊れる）。 |
| Antigravity CLI (`agy`) | `~/.gemini/antigravity-cli/brain/<id>/`, `.../conversations/<id>.db*`, `.../log/cli-*.log` | なし | `brain/<id>/` はセッションディレクトリ単位、SQLite 3 点セット（`.db` / `.db-shm` / `.db-wal`）は max mtime でグループ単位、CLI ログはファイル単位。`bin/` / `builtin/` / `cache/` / `knowledge/` / `settings.json` / `history.jsonl` は対象外。旧 `gemini` CLI は 2026-06-18 で停止済み・後継の Antigravity が同じ `~/.gemini/` を継承して使うため本 provider が一括で面倒を見ます（旧 `~/.gemini/tmp/` 残骸は **触らない**）。 |
| many-ai-cli | `~/.many-ai-cli/subscriptions/<vendor>/<profile>/` （`claude/.../projects/<encoded-cwd>/*.jsonl`, `codex/.../sessions/YYYY/MM/DD/rollout-*.jsonl`, `grok/.../sessions/<encoded>/<uuid>/`） | なし | many-ai-cli は各ベンダー CLI を profile ごとの HOME で 起動するため、profile 配下はそのベンダー本来のレイアウトと同じ形になります。判定規則は同じベンダーの ネイティブ provider と揃えたものを profile ごとに適用します。対象はセッション記録のパスのみで、profile 直下の設定ファイル・workbench のソース・`history.jsonl`・セッション索引には触れません。ネイティブ provider が無いベンダーは推測せずスキップします。 |

provider 単位の有効/無効・retention 上書きは `~/.ai-log-clean/config.toml` で設定できます（`npx -y github:ishizakahiroshi/ai-log-clean init` で雛形生成）。

## 安全設計

ファイルを消すツールなので、既定は保守的にしてあります。

- **既定はアーカイブのみ。** 保持期間を超えたものは `~/.ai-log-clean/quarantine/<YYYY-MM-DD>/` にディレクトリ構造ごと退避します（圧縮なし）。現地時間で退避日の翌日午前0時から満30日が過ぎると、次の通常実行の冒頭にその日付の分を削除します。`quarantine prune` は日付単位で削除するため、`--provider` は受け付けません。
- **Copilot の復元。** 新たに退避するログとセッションは `copilot.logs` と `copilot.session-state` に分けて保存します。`--provider copilot` で両方を復元できます。古い退避分で、サブフォルダー内の `process-*.log` の元の場所を特定できないときは、`ambiguous-copilot-root` と表示してファイルを退避先に残します。保持期限が切れる前に、元の場所を確認してコピーしてください。
- **quarantine から戻せる。** `quarantine list` では残り保持日数を表示し、`quarantine prune --dry-run` で期限切れ batch の掃除を確認できます。`quarantine restore <YYYY-MM-DD>` は既存の戻り先を skip しますが、明示した `--force` 時だけ上書きします。まず `restore --dry-run` を推奨します。
- **戻したログは 30 日間そのまま残る。** 戻したログの日付は古いままなので、`quarantine restore` で戻したものは、戻してから 30 日の間は掃除の対象にしません（`--delete` や `budget_bytes` でも同じ）。30 日を過ぎると、ほかのログと同じ扱いに戻ります。複数のファイルでできたセッションは、まとめて残します。残しているログの数は `--dry-run`・`status`・`doctor` に出ます。元の場所と戻した時刻だけを `~/.ai-log-clean/restored/` に保存し、30 日を過ぎた分は自動で消します。この一覧を読めない・書けないときも掃除と restore は止まらず、そのことを表示します（その場合、戻したログがまた掃除されることがあります）。`--ref` でこの機能より古い commit に固定したジョブは、この一覧を知らないので、`install` をやり直して固定を進めてください。
- **実削除は `--delete` 明示時のみ。** CLI で渡すか、`config.toml` の `defaults.delete = true` で常時 ON にできます。
- **`--dry-run` は計画だけ表示**して何も触りません。
- **`--max-deletes N`** で 1 回の削除上限を設定。暴走しても N 件で止まります。効くのは自分で付けて実行したときで、`install` が登録する毎日のジョブは上限なしで動きます。一緒に動かす必要のあるファイル（Antigravity の `.db` / `.db-shm` / `.db-wal` の 3 点）は 1 組で数え、N の残りに組の全部が入らないときは分けずに次回へ回します。`budget_bytes` でも、組は全部を選ぶか、まったく選ばないかのどちらかです。
- **provider 単位で隔離。** ある provider の掃除失敗が他の provider を巻き込みません。各 provider の成功/失敗が個別に報告され、終了コードは最悪値を反映します。
- **自動化向け出力。** `list`・`status`・`run` は `--json` を受け付けます。`run --json` は stdout に JSON 1 オブジェクトだけを出し、進捗は stderr に出します。

## 設定

`~/.ai-log-clean/config.toml`:

```toml
[defaults]
retention_days = 60
delete         = false   # 既定はアーカイブ・true または --delete で削除
# budget_bytes = "2GB"   # 容量の上限（任意・下の説明を参照）

[providers.claude_code]
enabled = false          # Claude Code 本体の cleanupPeriodDays に任せる

[providers.codex]
enabled        = true
retention_days = 90      # codex だけ長めに残す

[providers.copilot]
enabled = true

[providers.cursor_agent]
enabled        = true
retention_days = 30

[providers.opencode]
enabled = true

[providers.grok]
enabled       = true
exclude_files = ["logs/unified.jsonl"]

[providers.antigravity]
enabled = true

[providers.many_ai_cli]
enabled = true
```

`npx -y github:ishizakahiroshi/ai-log-clean init` でこの雛形が `~/.ai-log-clean/config.toml` に書き出されます。

`budget_bytes`（または `run --budget SIZE`）は、有効な provider のログの合計サイズの上限です。retention での掃除のあとも上限を超えていれば、収まるまで、残りのセッションを古い順にアーカイブします（`retention_days` より新しいものも対象になります）。単位は `KB` / `MB` / `GB`。アーカイブしたファイルは quarantine に 30 日残るので、ディスクが空くのはそのあとです（`--delete` ならすぐ空きます）。`quarantine restore` で戻したログは、30 日の間は選ばれず、上限の計算にも入りません（戻したログのせいで新しいセッションが退避されることはありません）。

`config.toml` に効かないセクションやキー（provider 名の綴り違いなど）があると、`run` と `doctor` がその名前を表示します。

`install --retention-days N` を付けると N が毎日のジョブに固定され、`[defaults] retention_days` より優先されます。付けなければ、毎日のジョブは毎回 `config.toml` を読みます。登録済みのジョブが値を固定していると `doctor` に `Job` の行が出ます。`config.toml` に従わせるには、`--retention-days` を付けずに `install` をやり直してください。

## 配布モデル

`ai-log-clean` は **npm registry に publish していません**。`npx` / `bunx` ともに GitHub spec（`github:owner/repo`）を受け取れるので、1 コマンドで実行でき、PC 上にグローバルインストール物が残りません。リリースチャネルは `main` ブランチ 1 本のみ。push = 配布です。

**推奨ランナーは `npx -y`。** npx は毎回 GitHub HEAD を見るので、`main` への push が次回起動時に届きます。bunx は GitHub spec を強めにキャッシュするため、bun ユーザーは古いコミットを掴み続けることがあります。

強制リフレッシュ / 特定コミットでの 1 回の実行:

```sh
# bunx のキャッシュを消して次回再取得（PowerShell）
Remove-Item -Recurse -Force "$env:TEMP\bunx-*ai-log-clean*"

# bunx のキャッシュを消して次回再取得（bash / zsh）
rm -rf "${TMPDIR:-/tmp}"/bunx-*ai-log-clean*

# 特定コミットで 1 回だけ実行（npx / bunx どちらでも同じ書式）
npx -y 'github:ishizakahiroshi/ai-log-clean#<commit-sha>' --dry-run
bunx 'github:ishizakahiroshi/ai-log-clean#<commit-sha>' --dry-run
```

spec に付けたコミットは、打ったそのコマンドだけに効きます。既定では、`install` が登録する毎日のジョブは `npx -y github:ishizakahiroshi/ai-log-clean run` を実行するので、`install` 自体を固定したコミットで打っても、毎日の実行はその日の `main` の HEAD を使います。

毎日のジョブも固定したいときは、`--ref` にコミット ID（16 進 7〜40 桁。ブランチ名・タグ名は受け付けません）を渡します:

```sh
npx -y github:ishizakahiroshi/ai-log-clean install --ref <commit-sha>
```

ジョブは毎日 `github:ishizakahiroshi/ai-log-clean#<commit-sha>` を実行します。あとから `main` に入った悪い commit はそのジョブに届きませんが、修正も届きません。固定を進めるには `install --ref <新しい commit-sha>` を、`main` に従わせるには `--ref` を付けずに `install` をやり直してください。

トレードオフ: `--ref` を付けないと、`main` への悪い commit は毎日のジョブにも即配布されます。既定はアーカイブのみなので、不具合のある回に移されたファイルは quarantine に入り、30 日間は戻せます。毎日のジョブは `--max-deletes` を渡しません。この上限は、自分で付けて実行したときだけ効きます。どちらも悪意のあるコードへの守りにはなりません（乗っ取られた commit は利用者の権限で動きます）。

## 姉妹プロジェクト

**複数の AI CLI を並列に動かす** ときの承認操作・ダッシュボードは [many-ai-cli](https://github.com/ishizakahiroshi/many-ai-cli) が担当します。`ai-log-clean` は意図的に独立しています — AI CLI を 1 つしか使わない人にもそのまま役立つ性質のため。

## ライセンス

[MIT](./LICENSE) © ishizakahiroshi
