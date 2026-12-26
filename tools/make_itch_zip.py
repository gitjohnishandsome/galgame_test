"""
把遊戲打包成可以上傳到 itch.io（或任何靜態網站）的 zip

用法（在專案資料夾執行，或雙擊「打包到itch.bat」）：
    python tools/make_itch_zip.py                 只打包「劇情真的用到」的素材
    python tools/make_itch_zip.py --all-assets    assets 資料夾裡的素材全部打包
    python tools/make_itch_zip.py --out 名稱.zip   指定輸出檔名

做了什麼：
  1. 只放遊戲需要的檔案：index.html、style.css、engine.js、chars.json、chapters/、assets/ 裡被用到的素材。
  2. 一定不會放：tools/（編輯器）、raw/、原小說/、筆記、備份、.git、說明書、.bat 等。
  3. 檢查：劇情引用了卻不存在的素材、檔名含中文或空白、特別大的檔案、檔案總數與總大小。
  4. 輸出到 dist/，index.html 在 zip 的最外層（itch.io 要求）。

注意：打包結果會公開給任何能下載或玩到的人，上傳前請確認內容是你要公開的版本。
"""
import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
CORE = ["index.html", "style.css", "engine.js", "chars.json"]
DIRS = {"bg": "bg", "cg": "cg", "pic": "cg", "bgm": "bgm", "se": "se", "voice": "voice"}
# 指令名稱後面可以接的「選項」（和 engine.js 的 normArg 規則一致）：檔名可含空白，要把尾端的選項拿掉
OPT = {"bg": r"^(fade|cut|black)$", "cg": r"^(up|down|left|right|pic|\d+(\.\d+)?)$", "pic": r"^(left|center|right|above|push)$",
       "bgm": r"^\d+(\.\d+)?$", "se": r"^(loop|\d+(\.\d+)?)$", "voice": r"^$"}
BIG_MB = 3.0


def file_arg(cmd, arg):
    """從指令的參數取出檔名（沒有檔名則回傳 None）"""
    toks = arg.split()
    if not toks or toks[0] == "off":
        return None
    end = len(toks)
    while end > 1 and re.match(OPT.get(cmd, r"^$"), toks[end - 1]):
        end -= 1
    return " ".join(toks[:end])


def mb(n):
    return f"{n / 1024 / 1024:.2f} MB"


def collect(all_assets):
    cfg = json.loads((ROOT / "chapters" / "index.json").read_text(encoding="utf-8"))
    chars = json.loads((ROOT / "chars.json").read_text(encoding="utf-8"))
    need, problems = {}, []        # 相對路徑 -> 來源說明

    def add(rel, why):
        need.setdefault(rel, why)

    for k, d in (("titleBg", "bg"), ("titleLogo", "bg"), ("titleSubLogo", "bg"), ("titleBgm", "bgm")):
        if cfg.get(k):
            add(f"assets/{d}/{cfg[k]}", f"index.json 的 {k}")
    for t in cfg.get("titleThemes", []):                    # 全收集後可以更換的標題桌布與音樂
        for k, d in (("bg", "bg"), ("bgm", "bgm")):
            if t.get(k):
                add(f"assets/{d}/{t[k]}", f"index.json 的標題主題「{t.get('name', '')}」")
    hover = cfg["uiHoverSe"] if "uiHoverSe" in cfg else "ui_hover.wav"
    if hover:
        add(f"assets/se/{hover}", "按鈕移入音效")
    add("chapters/index.json", "章節清單")
    for d in ("up", "down"):
        add(f"assets/se/gauge/2_caramel_drop_{d}.wav", "計量表音效")
    # 鑑賞模式：鎖頭圖、縮圖（assets/cg/thumbs/）、gallery.json（有的話）
    for extra in ("assets/items/locker_2.png", "gallery.json"):
        if (ROOT / extra).exists():
            add(extra, "鑑賞模式")
    for c in cfg.get("chapters", []):
        f = ROOT / "chapters" / f"{c['id']}.txt"
        if not f.exists():
            problems.append(f"章節清單裡有 {c['id']}，但找不到 chapters/{c['id']}.txt")
            continue
        add(f"chapters/{c['id']}.txt", f"章節 {c['id']}")
        for n, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
            m = re.match(r"^@(\w+)\s*(.*)$", line.strip())
            if not m:
                continue
            cmd, arg = m.group(1), m.group(2).strip()
            if cmd in DIRS:
                name = file_arg(cmd, arg)
                if name:
                    add(f"assets/{DIRS[cmd]}/{name}", f"{c['id']}.txt 第 {n} 行")
                    if cmd in ("cg", "pic"):                        # CG 的鑑賞縮圖也要一起打包（沒有縮圖就略過，遊戲會改用原圖）
                        thumb = f"assets/cg/thumbs/{Path(name).stem}.webp"
                        if (ROOT / thumb).is_file():
                            add(thumb, f"{c['id']}.txt 第 {n} 行的縮圖")
            elif cmd == "se" and arg.startswith("off"):
                pass
            elif cmd == "show":
                a = arg.split()
                if len(a) >= 2 and a[0] in chars:
                    sp = chars[a[0]].get("sprites", {}).get(a[1])
                    if sp:
                        add(f"assets/chars/{sp}", f"{c['id']}.txt 第 {n} 行")
                    else:
                        problems.append(f"{c['id']}.txt 第 {n} 行：角色 {a[0]} 沒有登記表情「{a[1]}」")
    # 循環音效：@se 檔名 loop 也算（DIRS 已處理，因為 se 在 DIRS 裡）
    if all_assets:
        for p in sorted(ASSETS.rglob("*")):
            if p.is_file() and not p.name.endswith(".part"):
                add(p.relative_to(ROOT).as_posix(), "--all-assets")
    return need, problems


def main():
    ap = argparse.ArgumentParser(description="打包成 itch.io 可上傳的 zip")
    ap.add_argument("--all-assets", action="store_true", help="assets 裡的素材全部打包（預設只打包劇情用到的）")
    ap.add_argument("--out", default="game_itch.zip", help="輸出檔名（放在 dist/ 底下）")
    args = ap.parse_args()

    need, problems = collect(args.all_assets)
    files, missing = [], []
    for rel in CORE:
        (files if (ROOT / rel).exists() else missing).append(rel)
    for rel, why in need.items():
        (files if (ROOT / rel).is_file() else missing).append(rel if (ROOT / rel).is_file() else f"{rel}　← {why}")

    if missing:
        print("── ✗ 找不到的檔案（遊戲裡會缺圖或沒有聲音）──")
        for m in missing:
            print("  ✗", m)
    if problems:
        print("── ⚠ 劇情問題 ──")
        for p in problems:
            print("  ⚠", p)

    files = sorted(set(files))
    dist = ROOT / "dist"
    dist.mkdir(exist_ok=True)
    out = dist / args.out
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for rel in files:
            z.write(ROOT / rel, rel)

    sizes = {}
    total = 0
    big, odd = [], []
    for rel in files:
        s = (ROOT / rel).stat().st_size
        total += s
        top = rel.split("/")[0] if "/" in rel else "（根目錄）"
        sub = "/".join(rel.split("/")[:2]) if rel.startswith("assets/") else top
        sizes[sub] = sizes.get(sub, 0) + s
        if s > BIG_MB * 1024 * 1024:
            big.append((rel, s))
        if re.search(r"[^\x00-\x7f]|\s|[()\[\]]", Path(rel).name):
            odd.append(rel)

    print(f"\n已輸出：{out}")
    print(f"檔案數量：{len(files) } 個　　原始大小：{mb(total)}　　壓縮後 zip：{mb(out.stat().st_size)}")
    print("── 各資料夾大小 ──")
    for k, v in sorted(sizes.items(), key=lambda kv: -kv[1]):
        print(f"  {k}: {mb(v)}")
    if big:
        print(f"── ⚠ 超過 {BIG_MB:.0f} MB 的檔案（玩家第一次載入會比較慢，建議壓縮）──")
        for rel, s in sorted(big, key=lambda x: -x[1]):
            print(f"  {rel}: {mb(s)}")
    if odd:
        print("── ⚠ 檔名含中文、空白或括號（遊戲可以用，但上傳平台時偶爾會出問題，建議改成英文與數字）──")
        for rel in odd:
            print("  ", rel)
    print("\n上傳前請確認：這個 zip 裡的內容，是你要公開給玩家的版本。")
    if missing:
        sys.exit(1)


if __name__ == "__main__":
    main()
