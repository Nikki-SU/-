"""
把完整的思源宋体 CJK 按本软件实际用到的字符做成子集。
来源：E:/DSH/home/dsh-claude-style/fonts/DSH-Serif-CJK.ttf（思源宋体，与 Claude 主题同源）
输出：fonts/NotoSerifSC.ttf（几百 KB，覆盖页面全部中文 + 标点 + 数字 + 拉丁）

用法： python scripts/make_font_subset.py
"""
import os
import re
from fontTools import subset

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = r"E:/DSH/home/dsh-claude-style/fonts/DSH-Serif-CJK.ttf"
OUT = os.path.join(ROOT, "fonts", "NotoSerifSC.ttf")

# 收集所有会出现在界面上的文本
texts = []
for rel in ["src-web/app.js", "src-web/demo-content.js", "src-web/engine.js", "src-web/parser.js", "index.html"]:
    p = os.path.join(ROOT, rel)
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            texts.append(f.read())

chars = set("".join(texts))
# 常用中文标点、全角字符、数字、拉丁字母、空格
chars.update("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
chars.update("，。、；：？！（）【】《》—…·「」『』￥％＋－／＝〈〉“”‘’（）×✓✗▾▴＋")
chars.update(" \t")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
options = subset.Options()
options.set(layout_features=["*"], name_IDs=["*"], name_languages=["*"])
options.notdef_outline = True
options.recalc_bounds = True
options.drop_tables += ["DSIG"]

font = subset.load_font(SRC, options)
subsetter = subset.Subsetter(options=options)
subsetter.populate(unicodes=[ord(c) for c in chars if 32 <= ord(c) < 0x110000])
subsetter.subset(font)
subset.save_font(font, OUT, options)

print("输出:", OUT)
print("子集字符数:", len(chars))
print("文件大小: %.1f KB" % (os.path.getsize(OUT) / 1024))
