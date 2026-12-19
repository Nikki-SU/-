"""
生成软件内嵌的开源中英文字体（本地 woff2 + ttf）。

中文字体：霞鹜新致宋 LXGW Neo ZhiSong Plus（SIL OFL 1.1，霞鹜文楷同系列的宋体）
  下载：https://github.com/lxgw/LxgwNeoZhiSong/releases/latest/download/LXGWNeoZhiSongPlus.ttf
英文字体：Crimson Pro 可变字重（SIL OFL 1.1）
  下载：https://github.com/google/fonts/raw/main/ofl/crimsonpro/CrimsonPro%5Bwght%5D.ttf

做法：
- 中文按 GB2312 全部汉字/符号 + src-web/*.js + courses/*.md + index.html 的字符切子集，
  覆盖所有常用中文，导入其它课程时也不会回退系统字体。
- 英文保留 Crimson Pro 可变字体全部字形（体积很小）。
- 源字体不提交仓库；重建时用环境变量 LXGW_SRC / CRIMSON_SRC 指向下载的 TTF，
  或放到 fonts/src/ 下。

用法： python scripts/make_font_subset.py
"""
import os
from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONT_DIR = os.path.join(ROOT, "fonts")
SRC_CJK = os.environ.get("LXGW_SRC", os.path.join(FONT_DIR, "src", "LXGWNeoZhiSongPlus.ttf"))
SRC_LAT = os.environ.get("CRIMSON_SRC", os.path.join(FONT_DIR, "src", "CrimsonPro[wght].ttf"))

OUT_CJK = os.path.join(FONT_DIR, "LXGWNeoZhiSong")
OUT_LAT = os.path.join(FONT_DIR, "CrimsonPro")

chars = set()

# GB2312 一级/二级汉字 + 全角符号（覆盖现代中文常用字）
for hi in range(0xA1, 0xF8):
    for lo in range(0xA1, 0xFF):
        try:
            chars.add(bytes([hi, lo]).decode("gb2312"))
        except Exception:
            pass

# 界面脚本与全部课程 Markdown
web_dir = os.path.join(ROOT, "src-web")
for name in sorted(os.listdir(web_dir)):
    if name.endswith(".js"):
        chars.update(open(os.path.join(web_dir, name), encoding="utf-8").read())
courses_dir = os.path.join(ROOT, "courses")
if os.path.isdir(courses_dir):
    for name in sorted(os.listdir(courses_dir)):
        if name.endswith(".md"):
            chars.update(open(os.path.join(courses_dir, name), encoding="utf-8").read())
for rel in ["index.html"]:
    p = os.path.join(ROOT, rel)
    if os.path.exists(p):
        chars.update(open(p, encoding="utf-8").read())

# 基础拉丁、数字、标点
chars.update("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ \t")
chars.update("，。、；：？！（）【】《》—…·「」『』￥％＋－／＝〈〉“”‘’（）×")

os.makedirs(FONT_DIR, exist_ok=True)
options = subset.Options()
options.set(layout_features=["*"], name_IDs=["*"], name_languages=["*"])
options.notdef_outline = True
options.recalc_bounds = True
options.drop_tables += ["DSIG"]

# 中文
font = subset.load_font(SRC_CJK, options)
subsetter = subset.Subsetter(options=options)
subsetter.populate(unicodes=[ord(c) for c in chars if 32 <= ord(c) < 0x110000])
subsetter.subset(font)
subset.save_font(font, OUT_CJK + ".ttf", options)
tt = TTFont(OUT_CJK + ".ttf")
tt.flavor = "woff2"
tt.save(OUT_CJK + ".woff2")

# 英文（Crimson Pro 可变字体，体积小，直接全量转 woff2）
lat = TTFont(SRC_LAT)
lat.flavor = "woff2"
lat.save(OUT_LAT + ".woff2")
lat2 = TTFont(SRC_LAT)
lat2.save(OUT_LAT + ".ttf")

print("中文子集字符数:", len(chars))
for p in [OUT_CJK + ".ttf", OUT_CJK + ".woff2", OUT_LAT + ".ttf", OUT_LAT + ".woff2"]:
    print("输出:", p, "%.1f KB" % (os.path.getsize(p) / 1024))
