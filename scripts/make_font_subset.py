"""
生成软件内嵌的开源中英文字体（本地 woff2 + ttf）。

中文字体：霞鹜新致宋 LXGW Neo ZhiSong Plus（SIL OFL 1.1，霞鹜文楷同系列的宋体）
  下载：https://github.com/lxgw/LxgwNeoZhiSong/releases/latest/download/LXGWNeoZhiSongPlus.ttf
英文字体：Crimson Pro 可变字重（SIL OFL 1.1）
  下载：https://github.com/google/fonts/raw/main/ofl/crimsonpro/CrimsonPro%5Bwght%5D.ttf

为了"以后导入任何课程都不回退系统字体"：
- 主字体（LXGWNeoZhiSong.*）：GB2312 全部汉字/符号 + src-web/*.js + courses/*.md + index.html 字符
  → 覆盖现代中文常用字与当前全部界面/课程，首次加载约 1.2MB woff2。
- 扩展字体（LXGWNeoZhiSong-ext.woff2）：整份霞鹜新致宋里除主字体外的全部字形
  （CJK 基本区+扩展A 共 2.7 万字、日文假名、希腊/西里尔、带圈数字、箭头、制表符等）
  → 在 CSS 中作为同一字体族后面的后备字体，只有出现主字体没有的字符时才按需下载。
- 英文：Crimson Pro 可变字体全量（体积很小）。

源字体不提交仓库；重建时用环境变量 LXGW_SRC / CRIMSON_SRC 指向下载的 TTF，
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

# ---------------- 主字体字符集 ----------------
base_chars = set()

# GB2312 一级/二级汉字 + 全角符号（覆盖现代中文常用字）
for hi in range(0xA1, 0xF8):
    for lo in range(0xA1, 0xFF):
        try:
            base_chars.add(bytes([hi, lo]).decode("gb2312"))
        except Exception:
            pass

# 界面脚本与全部课程 Markdown
web_dir = os.path.join(ROOT, "src-web")
for name in sorted(os.listdir(web_dir)):
    if name.endswith(".js"):
        base_chars.update(open(os.path.join(web_dir, name), encoding="utf-8").read())
courses_dir = os.path.join(ROOT, "courses")
if os.path.isdir(courses_dir):
    for name in sorted(os.listdir(courses_dir)):
        if name.endswith(".md"):
            base_chars.update(open(os.path.join(courses_dir, name), encoding="utf-8").read())
for rel in ["index.html"]:
    p = os.path.join(ROOT, rel)
    if os.path.exists(p):
        base_chars.update(open(p, encoding="utf-8").read())

# 基础拉丁、数字、标点
base_chars.update("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ \t")
base_chars.update("，。、；：？！（）【】《》—…·「」『』￥％＋－／＝〈〉“”‘’（）×")

os.makedirs(FONT_DIR, exist_ok=True)


def make_options():
    options = subset.Options()
    options.set(layout_features=["*"], name_IDs=["*"], name_languages=["*"])
    options.notdef_outline = True
    options.recalc_bounds = True
    options.drop_tables += ["DSIG"]
    return options


def subset_to(src, chars, out_ttf=None, out_woff2=None):
    options = make_options()
    font = subset.load_font(src, options)
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=[ord(c) for c in chars if 32 <= ord(c) < 0x110000])
    subsetter.subset(font)
    if out_ttf:
        subset.save_font(font, out_ttf, options)
        tt = TTFont(out_ttf)
        tt.flavor = "woff2"
        tt.save(out_woff2)
    else:
        font.flavor = "woff2"
        font.save(out_woff2)


# ---------------- 主字体：常用字 ----------------
OUT_BASE = os.path.join(FONT_DIR, "LXGWNeoZhiSong")
subset_to(SRC_CJK, base_chars, OUT_BASE + ".ttf", OUT_BASE + ".woff2")
print("主字体字符数:", len(base_chars), "| woff2 %.0f KB" % (os.path.getsize(OUT_BASE + ".woff2") / 1024), flush=True)

# ---------------- 扩展字体：整份字体中主字体未覆盖的全部字形（按需加载） ----------------
full_cmap = TTFont(SRC_CJK, lazy=True).getBestCmap()
ext_chars = {chr(cp) for cp in full_cmap if 32 <= cp < 0x110000} - base_chars
OUT_EXT = os.path.join(FONT_DIR, "LXGWNeoZhiSong-ext.woff2")
subset_to(SRC_CJK, ext_chars, None, OUT_EXT)
print("扩展字体字符数:", len(ext_chars), "| woff2 %.0f KB" % (os.path.getsize(OUT_EXT) / 1024), flush=True)

# ---------------- 英文字体：Crimson Pro 可变字体全量 ----------------
OUT_LAT = os.path.join(FONT_DIR, "CrimsonPro")
lat = TTFont(SRC_LAT)
lat.flavor = "woff2"
lat.save(OUT_LAT + ".woff2")
lat2 = TTFont(SRC_LAT)
lat2.save(OUT_LAT + ".ttf")
print("Crimson Pro: ttf %.0f KB / woff2 %.0f KB" % (os.path.getsize(OUT_LAT + ".ttf") / 1024, os.path.getsize(OUT_LAT + ".woff2") / 1024), flush=True)
