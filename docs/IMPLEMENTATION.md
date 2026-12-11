# Audio Lab — 実装構造

現行仕様: [PLAYER_TRANSPORT_CONTRACT.md](PLAYER_TRANSPORT_CONTRACT.md)。ビルド・公開とテストは [web-demo/README.md](../web-demo/README.md)。

| 責務 | 現行所有元 |
| --- | --- |
| 製品画面・操作結合 | web-demo/index.html, app.mjs, style.css |
| モデル定義・通常/任意研究経路の能力 | model-route.mjs |
| source sample座標と時計 | source-timeline.mjs, player-display-clock.mjs |
| 局所PCM読込・優先順位・世代・cache | progressive-audio-source.mjs, progressive-source-cache.mjs |
| 永続PCM経路・レンダリング・コマンド | source-pcm-bridge.mjs, source-pcm.worklet.js, source-pcm-renderer.mjs |
| モデル固有DSP | source-spectral.mjs, source-granular.mjs, source-dual.mjs, source-am.mjs, source-rust.mjs 等 |
| 任意個別波長研究経路 | lab-stream.mjs, lab-processor.worker.mjs, lab-dsp.mjs, period-joint*.mjs |
| 波形・目印・長押し | player-wave-editor.mjs, overview-scrub.mjs, waveform-range-peaks.mjs, player-ab-markers.mjs, press-repeat.mjs |
| 音量/mute・音声出力 | audio-output-level.mjs, audio-route.mjs（新共通routerの通常app採用は別工程） |
| 公開資産 | stage-pages.mjs, .github/workflows/pages.yml |

通常のsource-time clockを各DSPが重複所有しない。Rustは固定上流snapshot内coreをWASMにビルドして利用。段階PCMと波形の取得範囲は音源長から独立して制御する。個別波長の研究Workerとrootの旧オフライン実験は通常プレイヤーと区別する。

初期オフラインモデルの式・制限・研究ロードマップは [旧IMPLEMENTATION.md（固定Git履歴）](https://github.com/kinoko34077/audio-time-frequency-lab/blob/81b770f27a486a72d5f9372465973f4747d8c419/docs/IMPLEMENTATION.md) および [SPECIFICATION.md](SPECIFICATION.md) に保存。音響・実機・既知の欠損問題は #2/#8/#113 で管理し、全品質を合格としない。
