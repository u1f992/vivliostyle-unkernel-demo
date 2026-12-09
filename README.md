# vivliostyle-unkernel-demo

[vivliostyle-cli](https://github.com/vivliostyle/vivliostyle-cli)のLinux/arm64コンテナイメージを[unkernel](https://github.com/pithings/unkernel)で実行し、PDFを組版するデモ。unkernelはWebAssemblyにコンパイルしたLinuxカーネルで、aarch64のユーザ空間をエミュレーションする。同じイメージをNode.jsとブラウザの両方で実行できる。

原稿、CSS、フォントは、ゲストの`/data`にマウントするディレクトリで与える。既定ではゲストにネットワークはない。オプションで、外部のHTTP/HTTPSをホストの`fetch()`で取得できる（[ネットワーク](#ネットワーク)）。

- 必要なもの：Node.js 24以上、Docker（buildx）
- ブラウザはJSPI（`WebAssembly.Suspending`）に対応している必要がある。動作確認はChrome 158
- `example/`の組版は55秒〜1分40秒で、x86_64のネイティブ実行の約26〜47倍（[所要時間](#所要時間)）

## 準備

```console
$ npm install
$ npm run image    # dist/vivliostyle.ext4を生成
$ npm run font     # example/NotoSerif-Regular.ttfを取得
```

## Node.jsでの実行

```console
$ npm run example
$ ls example/out.pdf
```

`node/run.mjs`は、ホストのディレクトリをゲストの`/data`にマウントし、残りの引数でゲスト内の`vivliostyle`を実行する。ゲストが書いたファイルはそのままホストのディレクトリに現れる。標準出力と標準エラー出力はホストへ転送され、終了コードはゲストのプログラムのものになる。

```console
$ node node/run.mjs --data path/to/project -- build manuscript.md -o out.pdf
```

`--entrypoint`でほかのプログラムを実行できる。オプションの一覧は`node node/run.mjs --help`を参照。

```console
$ node node/run.mjs --entrypoint sh -- -c 'uname -m'
aarch64
```

## ブラウザでの実行

```console
$ npm run serve    # http://localhost:8080/
```

ページは起動時に`example/manuscript.md`をテキストボックスへ読み込み、`example/NotoSerif-Regular.ttf`とあわせてメモリ内のファイルシステムに書き込む。このファイルシステムがゲストの`/data`になる。Build PDFを押すと`vivliostyle build manuscript.md -o out.pdf`を実行し、生成されたPDFをダウンロードする。VMはページの読み込み時に1度だけ起動し、ビルドのたびに再利用する。

distroイメージはHTTPのRangeリクエストで、ゲストが読んだ範囲だけを取得する。`serve.mjs`はRangeリクエストに応答し、COOP/COEPヘッダを付与する。ページがcross-origin isolatedのとき、カーネルはWeb Workerで複数のCPUを使う。

## ネットワーク

ゲストにネットワークデバイスはなく、通信できるのはループバックだけである。外部のリソースは、ゲスト内のプロキシがホストの`fetch()`に取得させる。ホスト側にプロキシを用意する必要はない。

この方式は、[container2wasm](https://github.com/ktock/container2wasm)のfetchによるネットワーク（[examples/networking/fetch](https://github.com/ktock/container2wasm/tree/main/examples/networking/fetch)）に着想を得て、unkernelのインターフェイスに合わせて実装したものである。

```console
$ node node/run.mjs --net --data example -- build webfont.md -o webfont.pdf
```

`example/webfont.md`はGoogle Fontsを`@import`する原稿。ブラウザでは「外部のリソースを取得する」にチェックを入れてBuild PDFを押す。

取得の経路は次のとおり。

1. `--net`（ブラウザではチェックボックス）で、ゲスト内のプロキシ（`/usr/local/lib/fetch-proxy.mjs`）を起動する。ゲストのプログラムには、プロキシを指す環境変数（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`）と、Node.js用の`NODE_USE_ENV_PROXY`、`NODE_EXTRA_CA_CERTS`を与える。`vivliostyle build`には`--proxy-server`、`--proxy-bypass`、`--ignore-https-errors`も追加する
2. プロキシは`127.0.0.1:3128`で待ち受ける。起動時に認証局を生成し、その証明書を`/tmp/fetch-proxy-ca.pem`に書き出す。`https:`のリクエストは、接続先のホスト名ごとにこの認証局で署名した証明書でTLSを終端して平文にする。ループバック宛のリクエストはゲスト内でそのまま転送する
3. プロキシはリクエストごとに、ホストコマンド`host-fetch`を実行する。ホストコマンドはゲストからは通常のプログラムで、実体はホスト側の関数（`common/fetch-network.mjs`）である
4. ホスト側の関数は`fetch()`で取得して応答を返す。リクエストヘッダはCORS-safelistedなもの（`accept`など）だけを転送し、応答からは`content-encoding`など、`fetch()`による伸長後の本体と合わないヘッダを除く。取得の失敗は502として返す

ゲスト内のNode.jsは環境変数に従ってプロキシを使い、認証局の証明書を信頼するので、`fetch()`は証明書の検証つきで外部のHTTP/HTTPSを取得できる。Chromeはこの認証局を信頼しないため、`--ignore-https-errors`で証明書のエラーを無視する。どちらの場合も、実際のサーバの証明書はホストの`fetch()`が検証する。

ブラウザでは、取得できるのはCORSを許可するサイトに限られる。Node.jsにこの制約はない。

Google FontsのCSSは、リクエストの`User-Agent`によって内容が変わる。`example/webfont.md`では、Node.jsでは1個のTTFが、Chromeでは`unicode-range`で分割された6個のフォントが、PDFに埋め込まれた。300dpiの画像に変換した結果は同一だった。

## GitHub Pages向けのサイト

GitHub Pagesは1ファイル100MBまでで、COOP/COEPヘッダを返せない。この条件で配信できるサイトを`site/`に組み立てる。

```console
$ npm run site          # site/を生成
$ npm run serve:site    # http://localhost:8080/vivliostyle-unkernel-demo/
```

`make-site.mjs`は、ページに必要なファイルを`site/`へコピーし、distroイメージを64MiBごとのパーツ（`dist/vivliostyle.ext4.partNNN`）に分割して、サイズとパーツの一覧を`dist/vivliostyle.ext4.parts.json`に書く。パーツは無圧縮なので、イメージ上のオフセットからパーツとその中の位置が決まる。

ページが登録するService Worker（`sw.js`）が、次の2つを行う。

- **Rangeリクエストの変換**：`dist/vivliostyle.ext4`へのリクエストを、該当するパーツへのRangeリクエストに変換し、結果をつないで1つの応答として返す。unkernelからは、Rangeに対応した1つのファイルとして読める。`dist/vivliostyle.ext4.parts.json`がないサーバでは、リクエストをそのままサーバへ転送する
- **COOP/COEPヘッダの付与**：同一オリジンの応答にヘッダを加える。ヘッダを返さないサーバでは、ページは初回に1度だけ再読み込みして、cross-origin isolatedになる

`npm run serve:site`は、ヘッダを付与せず、プロジェクトサイトと同じサブパスで`site/`を配信する。

### デプロイ

リポジトリのSettings > Pagesで、SourceをGitHub Actionsにする。その後、Actionsタブから"Build and deploy to Pages"を手動で実行する（workflow_dispatch）。

[.github/workflows/gh-pages.yml](.github/workflows/gh-pages.yml)は、distroイメージの生成（`npm run image`）、フォントの取得（`npm run font`）、`site/`の組み立て（`npm run site`）、Pagesへのデプロイを行う。ビルド産物をリポジトリにコミットする必要はない。

`site/`は約790MiBで、GitHub Pagesの公開サイトの上限である1GBに収まる。

## distroイメージ

`image/Dockerfile`は、`ghcr.io/u1f992/vivliostyle-slim`のlinux/arm64イメージのファイルシステムを、unkernelが起動できるext4イメージに変換する。変換はファイルのコピーと`mke2fs`だけで、arm64のバイナリを実行しないため、QEMUなどのエミュレーションの設定は不要である。元のイメージはダイジェストで固定しており、同じ入力からは同じバイト列のイメージが生成される。

unkernelのベースinitramfsは、ラベルが`kwroot`のディスクを読み取り専用でマウントし、その上にtmpfsを重ねたoverlayをルートにして、`/usr/local/sbin/kw-init`を実行する。変換では次のファイルを追加する。

| パス | 内容 |
|---|---|
| `/usr/local/sbin/kw-init` | PID 1。unkernelのランタイム（`/usr/lib/kw/rc`）を実行し、ホストからのプログラム実行要求を受け付ける`kwbox tty serve`を常駐させる |
| `/usr/local/lib/fetch-proxy.mjs` | 外部のリソースをホストに取得させるプロキシ（[ネットワーク](#ネットワーク)） |
| `/usr/lib/kw-distro` | distroの名前 |
| `/usr/lib/kw-image` | 元のコンテナイメージの参照 |

コンテナイメージの設定のうち、ファイルシステムに含まれないもの（ユーザ、作業ディレクトリ、エントリポイント、環境変数）は`common/guest.mjs`が保持する。

## 所要時間

`example/manuscript.md`（1ページ）の`vivliostyle build`にかかった時間。2026-12-08に、14スレッドのx86-64ホスト（Linux）で計測した。unkernelは0.3.0-261207-8a09fc1、Node.jsは24.22.0、Chromeは158.0.8127.107。ネイティブは同じ`v11.6.0-0`のamd64イメージを`docker run`で実行した値で、比はファイルキャッシュが温まった2回目と3回目（2.1秒）に対するもの。

| 条件 | 所要時間 | ネイティブ比 |
|---|---|---|
| ネイティブDocker（amd64） | 2.8秒、2.1秒、2.1秒 | 1 |
| unkernel、Node.js、4 CPU | 56秒、55秒、62秒 | 約26〜30倍 |
| unkernel、Node.js、4 CPU、同じVMでの2回目 | 54秒、53秒、57秒 | 約25〜28倍 |
| unkernel、Chrome（ヘッドレス）、4 CPU | 61秒、60秒、60秒 | 約28〜29倍 |
| unkernel、Chrome（ヘッドレス）、4 CPU、`site/`を配信 | 61秒、60秒 | 約29倍 |
| unkernel、Node.js、1 CPU | 92秒、98秒 | 約44〜47倍 |

- VMの起動は0.1〜0.3秒
- `--net`で`example/webfont.md`を組版した場合は、Node.jsで71秒、Chrome（`site/`を配信）で79秒
- `site/`の配信では、1回のビルドでパーツへのRangeリクエストが1255〜1265回あり、776.0MiBのイメージのうち521.3〜525.0MiBを取得した
- 「同じVMでの2回目」の行を除き、unkernelの値は起動直後のVMでの1回目のビルドである。4 CPUの場合、最初の約17〜21秒はvivliostyle-cli自体の起動にかかる。同じVMでの2回目も同程度である
- 複数ページの原稿は未計測

出力されたPDFをGhostscriptで300dpiの画像に変換すると、Node.js、Chrome（`site/`の配信を含む）、ネイティブDocker（amd64）は同一だった。Node.jsとChromeのPDFの差は、作成日時と更新日時の4バイトである。

## 自動テスト

ヘッドレスのChromeでページを開き、Build PDFを実行して、生成されたPDFを`test/browser.pdf`に保存する。

```console
$ npm run test:browser
```

`npm run test:site`は、同じ検証を`npm run serve:site`と同じ条件の`site/`に対して行い、PDFを`test/site.pdf`に保存する。ページがcross-origin isolatedになることと、イメージがパーツから読まれたことも確かめる。`npm run test:net`は、さらにネットワークを有効にして`example/webfont.md`を組版し、PDFにGoogle Fontsのフォントが埋め込まれたことを確かめる（`test/site-net.pdf`）。

環境変数`CHROME`でChromeの実行ファイル（既定`google-chrome`）、`OUT_PDF`で出力先、`TIMEOUT_MS`で待ち時間の上限を指定できる。

## 構成

| パス | 内容 |
|---|---|
| `.github/workflows/gh-pages.yml` | distroイメージの生成から`site/`の組み立て、Pagesへのデプロイまでのworkflow |
| `image/Dockerfile` | コンテナイメージからdistroイメージへの変換 |
| `image/rootfs/` | distroイメージに追加するファイル |
| `common/guest.mjs` | ゲストでのプログラムの起動方法（Node.jsとブラウザで共用） |
| `common/fetch-network.mjs` | ホストコマンド`host-fetch`と、ゲスト内プロキシの起動（Node.jsとブラウザで共用） |
| `node/run.mjs` | Node.js用ドライバ |
| `index.html`／`main.js` | ブラウザUI |
| `sw.js` | Service Worker。Rangeリクエストのパーツへの変換と、COOP/COEPヘッダの付与 |
| `make-site.mjs` | GitHub Pages向けの`site/`の組み立てと、distroイメージの分割 |
| `serve.mjs` | ローカル配信用の静的サーバ |
| `example/` | サンプルの原稿（ローカルのフォントを使う`manuscript.md`と、Google Fontsを使う`webfont.md`）とフォント取得スクリプト |
| `test/browser.mjs` | ブラウザE2Eテスト |

## クレジット

- [unkernel](https://github.com/pithings/unkernel)：カーネルはGPL-2.0、JavaScript SDKはMIT
- [vivliostyle-cli](https://github.com/vivliostyle/vivliostyle-cli)（AGPL-3.0）：distroイメージの元になるコンテナイメージ（[u1f992/vivliostyle-slim](https://github.com/u1f992/vivliostyle-slim)）に含まれる
- [container2wasm](https://github.com/ktock/container2wasm)（Apache-2.0）：[ネットワーク](#ネットワーク)の方式の着想元
- [Noto Serif](https://github.com/notofonts/notofonts.github.io)（SIL Open Font License 1.1）：サンプルの原稿が使用する
