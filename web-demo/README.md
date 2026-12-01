# 現行Audio Labの起動・検証

通常製品の仕様は [PLAYER_TRANSPORT_CONTRACT.md](../docs/PLAYER_TRANSPORT_CONTRACT.md)、実装責務は [IMPLEMENTATION.md](../docs/IMPLEMENTATION.md)。旧Frequency Warp継承UIを現行操作とみなさない。

## 起動
公開先: https://kinoko34077.github.io/audio-time-frequency-lab/

リポジトリrootからCIと同じWASMビルド・公開ファイル抽出を行う（Node 22、Rust toolchain、Python 3.11相当のHTTPサーバー）。
```sh
rustup target add wasm32-unknown-unknown
cargo build --manifest-path upstream/frequency-warp-vst/core/Cargo.toml --release --target wasm32-unknown-unknown
node web-demo/stage-pages.mjs upstream/frequency-warp-vst/core/target/wasm32-unknown-unknown/release/frequency_warp_core.wasm
python3 -m http.server 8000 --directory _site
```
http://localhost:8000/ を開く。stage-pages.mjsは既存の依存グラフに沿って現行web-demoの必要資産のみを抽出する。_siteは生成先であり、root index.htmlは旧オフライン研究ページ。生のweb-demo/index.htmlを試す場合はCI同様にビルド済みWASMをweb-demo/dsp_core.wasmへ配置する必要がある。

## 検証
- `npm test` はCIと同じpre-WASM Node回帰を実行する単一入口（定義はroot package.json）。実Chrome・Rust/WASM・公開確認は別段階。全体の保証は [Pages workflow](../.github/workflows/pages.yml) のNode、Rust/WASM、実Chrome操作、公開確認を参照。個別のbrowser testはChrome/puppeteer-core等の前提を持つ。
- 通常の操作は再生タブと処理モデルタブで共有。速度・音程の独立、精密指定、波形/区間/目印、音量は現行仕様へ。WAV出力はHOLD、個別波長の研究経路は通常能力と異なる。
- CI・公開の成功は全端末や主観的な音質を保証しない。実機報告・PCM欠損・音響品質は所有Issueで扱う。

## 歴史資料
旧Frequency Warpプレビュー・A/B/C/Dエンジン・周波数グラフ・高調波等の記録は [旧README（固定Git履歴）](https://github.com/kinoko34077/audio-time-frequency-lab/blob/81b770f27a486a72d5f9372465973f4747d8c419/web-demo/README.md) に保存。上流の原本は [frequency-warp-vst](https://github.com/kinoko34077/frequency-warp-vst)、取り込み由来は [FREQUENCY_WARP_IMPORT.md](../upstream/FREQUENCY_WARP_IMPORT.md)。現行製品の説明として再導入しない。
