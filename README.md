# Audio Time–Frequency Lab

音源の速度・音程・再生位置・極短A/B区間を独立操作し、複数の信号処理モデルを試聴するローカル処理Webプレイヤー。

- [公開版](https://kinoko34077.github.io/audio-time-frequency-lab/) — 通常は再生タブから音源を選択。処理モデルタブでDSPを選択。
- [現行製品仕様](docs/PLAYER_TRANSPORT_CONTRACT.md) — 操作・座標・速度/音程・読み込み・機能の境界。
- [起動・検証方法](web-demo/README.md) — 公開版と同じ入口、Rust/WASM、CI。
- [実装構造](docs/IMPLEMENTATION.md) — 通常プレイヤー、任意研究経路、共有責務。
- [初期研究仕様（履歴）](docs/SPECIFICATION.md) / [個別周期モデル](docs/PERIOD_JOINT_MODEL.md)。

音源は端末内で処理し、外部へアップロードしない。段階的PCM読込、速度−8..+8（0・逆再生を含む）、独立音程、sample精度のA/B、固定中央ヘッド、音量/muteを通常経路で提供する。WAV書出しは保留、個別波長は任意研究機能。実音響品質・端末固有動作の保証は仕様書の受入境界を参照。

開発正本: [devflow AGENTS.md](https://github.com/kinoko34077/devflow/blob/main/AGENTS.md) / [#36](https://github.com/kinoko34077/audio-time-frequency-lab/issues/36) / [#113](https://github.com/kinoko34077/audio-time-frequency-lab/issues/113)。旧root実験ページおよびupstreamスナップショットは現行公開入口ではない。
