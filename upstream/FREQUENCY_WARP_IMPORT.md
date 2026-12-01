# Exact source import
Source: https://github.com/kinoko34077/frequency-warp-vst
Pinned source commit: e215a4c85e9ff88a856aba3fac25dc9de569febf
Exact tracked source files are under `upstream/frequency-warp-vst/` with their original relative paths and unmodified bytes.
Repository Git history, PRs, issues, secrets and credentials are not copied. This is an immutable source snapshot, not a fork with GitHub history.
Original `.github/workflows` files are inert here because they remain within the prefixed source snapshot.
Lab-specific models/time/pitch and the working public site are retained outside the snapshot; actual realtime overlay integration is a separate implementation/validation stage.

## 初回取り込みの完了・現行運用

初回の全192ファイルのbyte検証付き取り込みは [PR #10](https://github.com/kinoko34077/audio-time-frequency-lab/pull/10) と [run 39093343064](https://github.com/kinoko34077/audio-time-frequency-lab/actions/runs/39093343064) で完了。旧一回限りの取り込みWorkflowは [固定履歴](https://github.com/kinoko34077/audio-time-frequency-lab/blob/474a3d69d40b3d4d3ad1d15e3c483ed680bd9aec/.github/workflows/import-frequency-warp.yml) に保持し、現行mainの実行入口から退役する。固定snapshotの再取得や旧feature branchへの自動書込みは通常開発に不要。通常CIはこの既存snapshotのcoreをビルドする。将来の上流更新は必要な差分・依存・互換性・回帰を別の通常PRで評価する。
