"""
生成软件内嵌中文字体（宽字符集版）。

背景：界面正文使用内嵌字体；如果字体只包含当前页面/示例用到的字，
用户导入的新课程或换一篇内容时，缺字会回退到系统宋体，出现"有的粗有的细"。

做法：从 DSH-Prose（Anthropic 英文 + 思源宋体中文，500 字重）切出：
  - GB2312 全部汉字与符号（覆盖现代中文常用字）
  - src-web/*.js 与 courses/*.md 中的全部字符
  - ASCII 字母数字与常用标点
输出 fonts/NotoSerifSC.ttf 与 fonts/NotoSerifSC.woff2（页面优先加载 woff2）。

用法： python scripts/make_font_subset.py
"""
import os
from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = r"E:/DSH/home/dsh-claude-style/fonts/DSH-Prose.ttf"
OUT_TTF = os.path.join(ROOT, "fonts", "NotoSerifSC.ttf")
OUT_WOFF2 = os.path.join(ROOT, "fonts", "NotoSerifSC.woff2")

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
for rel in ["index.html"]:
    p = os.path.join(ROOT, rel)
    if os.path.exists(p):
        chars.update(open(p, encoding="utf-8").read())
courses_dir = os.path.join(ROOT, "courses")
if os.path.isdir(courses_dir):
    for name in sorted(os.listdir(courses_dir)):
        if name.endswith(".md"):
            chars.update(open(os.path.join(courses_dir, name), encoding="utf-8").read())

# 基础拉丁、数字、标点
chars.update("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ \t")
chars.update("，。、；：？！（）【】《》—…·「」『』￥％＋－／＝〈〉“”‘’（）×")

os.makedirs(os.path.dirname(OUT_TTF), exist_ok=True)
options = subset.Options()
options.set(layout_features=["*"], name_IDs=["*"], name_languages=["*"])
options.notdef_outline = True
options.recalc_bounds = True
options.drop_tables += ["DSIG"]

font = subset.load_font(SRC, options)
subsetter = subset.Subsetter(options=options)
subsetter.populate(unicodes=[ord(c) for c in chars if 32 <= ord(c) < 0x110000])
subsetter.subset(font)
subset.save_font(font, OUT_TTF, options)

tt = TTFont(OUT_TTF)
tt.flavor = "woff2"
tt.save(OUT_WOFF2)

print("输出:", OUT_TTF)
print("输出:", OUT_WOFF2)
print("子集字符数:", len(chars))
print("TTF: %.1f KB / WOFF2: %.1f KB" % (os.path.getsize(OUT_TTF) / 1024, os.path.getsize(OUT_WOFF2) / 1024))
