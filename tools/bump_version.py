#!/usr/bin/env python3
"""更新網站的版本號（每次改網站、上傳前執行一次）。

格式為台灣日期＋當天序號：YYYYMMDD_P0、YYYYMMDD_P1…（跨日從 P0 重新起算）。
會同步更新四個地方：
- index.html 的 <meta name="app-version">
- index.html 首頁的 #homeVer（Video Download · 版本號）
- sw.js 的 CACHE 名稱（離線用的暫存）
- version.json（網站會定期檢查它）

用法：python3 tools/bump_version.py
"""
import json
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

root = Path(__file__).resolve().parent.parent
today = datetime.now(ZoneInfo("Asia/Taipei")).strftime("%Y%m%d")

ver_file = root / "version.json"
patch = 0
if ver_file.exists():
    try:
        prev = json.loads(ver_file.read_text(encoding="utf-8")).get("version", "")
        m = re.fullmatch(rf"{today}_P(\d+)", str(prev))
        if m:
            patch = int(m.group(1)) + 1
    except Exception:
        pass
version = f"{today}_P{patch}"

index = root / "index.html"
html = index.read_text(encoding="utf-8")
html, n = re.subn(r'(<meta name="app-version" content=")[^"]*(")', rf"\g<1>{version}\2", html)
assert n == 1, "index.html 找不到 app-version"
html, n = re.subn(r'(<p class="lbl" id="homeVer">Video Download · )[^<]*(</p>)', rf"\g<1>{version}\2", html)
assert n == 1, "index.html 找不到 #homeVer"
index.write_text(html, encoding="utf-8")

sw = root / "sw.js"
js, n = re.subn(r"const CACHE = '[^']*';", f"const CACHE = 'vdl-{version}';", sw.read_text(encoding="utf-8"))
assert n == 1, "sw.js 找不到 CACHE"
sw.write_text(js, encoding="utf-8")

ver_file.write_text(json.dumps({"version": version}) + "\n", encoding="utf-8")
print("版本號：", version)
