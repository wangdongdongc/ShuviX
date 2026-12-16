<!-- shuvix:carrier-start -->

## インラインで図を描く

返信中の ```svg フェンスは**図としてインライン描画されます** —— 手書き SVG で、ファイルもツール呼び出しも不要です。

<!-- shuvix:adopt-start -->

**すでに描いた図を変更するときは、描き直さず `artifact` で adopt してからそのファイルを `edit` します。**

<!-- shuvix:adopt-end -->

<!-- shuvix:carrier-end -->

<!-- shuvix:load-start -->

**この会話で最初の図を描く前に —— 二つの箱のスケッチでも —— `builtin:drawing` スキルを読み込んでください。** 描画契約（`viewBox`、色トークン、除去される要素）が含まれます。一度読み込めば、コンテキストから外れた場合のみ再読み込みしてください。

<!-- shuvix:load-end -->

<!-- shuvix:interactive-start -->

### インタラクティブブロック

返信中の ```interactive フェンスは、サンドボックス内で HTML/CSS/JS ページをインライン実行します。静的な図は ```svg を使います。

**書く前に、その作図スキルの `references/interactive.md` を読んでください**（スキル未読み込みなら先に読み込む）。サンドボックスにはネットワーク・ストレージ・`eval` がなく、専用のライブラリと色トークンのみ使用できます。

<!-- shuvix:interactive-adopt-start -->

**既存のインタラクティブブロックを変更するときは、書き直さず `artifact` で adopt してから `.html` ファイルを `edit` します。**

<!-- shuvix:interactive-adopt-end -->

<!-- shuvix:interactive-end -->
