"""生成可移植的 3 页红/绿/蓝合成 PPTX 测试样本（用于 E2E 页面索引与翻页验收）。

依赖：python-pptx（已包含在 requirements.txt 中）。
用法：
    python scripts/e2e/make_rgb_pptx.py /path/to/accept003_3pages.pptx
"""

from __future__ import annotations

import sys
from pathlib import Path


def build_rgb_pptx(out_path: Path) -> Path:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt

    out_path.parent.mkdir(parents=True, exist_ok=True)
    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    pages = [
        ("PAGE 1 / ALPHA-RED", "一元一次方程的定义与移项法则", RGBColor(0xD9, 0x26, 0x26)),
        ("PAGE 2 / BETA-GREEN", "合并同类项与去括号步骤", RGBColor(0x1E, 0xA8, 0x4D)),
        ("PAGE 3 / GAMMA-BLUE", "方程检验与常见错因总结", RGBColor(0x25, 0x63, 0xEB)),
    ]

    for title, body, color in pages:
        slide = prs.slides.add_slide(blank)
        bg = slide.shapes.add_shape(1, Inches(0), Inches(0), prs.slide_width, prs.slide_height)
        bg.fill.solid()
        bg.fill.fore_color.rgb = color
        bg.line.fill.background()

        tb = slide.shapes.add_textbox(Inches(0.8), Inches(1.2), Inches(11.7), Inches(1.4))
        p = tb.text_frame.paragraphs[0]
        p.text = title
        p.font.size = Pt(40)
        p.font.bold = True
        p.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)

        tb2 = slide.shapes.add_textbox(Inches(0.8), Inches(3.0), Inches(11.7), Inches(2.0))
        p2 = tb2.text_frame.paragraphs[0]
        p2.text = f"知识点：{body}\n本页为自动化 E2E 合成样本（零外部依赖）。"
        p2.font.size = Pt(24)
        p2.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)

    prs.save(str(out_path))
    return out_path


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python scripts/e2e/make_rgb_pptx.py <output.pptx>", file=sys.stderr)
        return 2
    target = Path(sys.argv[1]).resolve()
    build_rgb_pptx(target)
    print(str(target))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
