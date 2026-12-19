# smile_small / mid / large

amused 的說話嘴型，不是從 Deskmate 匯入（`tools/import-luna-deskmate.py` 不會產生或覆寫它們）。

- 生成：2026-12-18，Codex CLI `-m gpt-6-luna`。底圖為 `luna_real_reassuring_closed.png`（amused 的閉嘴微笑就是它），墊成 1024×1536。
- 串接：large ← 底圖、mid ← large、small ← mid，每張只改開口高度，嘴角與唇寬不動。
- 合成：以 Deskmate `scripts/import-luna-realistic.py` 的 `register`、`overlay` 對位並校色（生成時以已移除的 `excited_closed` 為基準，嘴部與 `amused_closed` 同源），遮罩 `ellipse(206, 208, 34, 22, 0.3)`，y 191 以上淡出。下唇的平均色與對比匹配閉嘴微笑，上唇另外把玫瑰色加深（G −14%、B −12%、R −4%），避免說話時唇色變淡。
- 說話時最多只張到 `smile_mid`（`mouthLimit()`）：`smile_large` 露整排牙，像開懷大笑，跟 Luna 的個性不搭。這張檔案先留著，不會載入。
