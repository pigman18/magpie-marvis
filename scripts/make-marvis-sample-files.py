"""生成各种格式的小样例文件，供 marvis-client-run.mjs 的附件采集/测试使用。

用法：python -X utf8 scripts/make-marvis-sample-files.py [--out-dir DIR]
默认输出到仓库同级的 ../_marvis_capture/sample-files（不提交进仓库）。
"""
import argparse
import json
import os
import zipfile
from pathlib import Path


def make_png(path: Path):
    try:
        from PIL import Image, ImageDraw
        img = Image.new("RGB", (480, 240), (245, 248, 255))
        d = ImageDraw.Draw(img)
        d.rectangle([20, 20, 220, 100], fill=(52, 120, 246))
        d.ellipse([260, 40, 380, 160], fill=(255, 170, 60))
        d.text((30, 140), "MARVIS SAMPLE IMAGE 2026", fill=(20, 30, 50))
        d.text((30, 170), "Three shapes: blue square, orange circle", fill=(20, 30, 50))
        img.save(path, "PNG")
    except Exception:
        # 1x1 PNG fallback (valid image, minimal content)
        import base64
        path.write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
        ))


def make_pdf(path: Path):
    # Minimal valid single-page PDF with ASCII text.
    content = b"BT /F1 18 Tf 50 150 Td (Q4 Revenue: 1.2M USD. Growth: 18 percent.) Tj ET"
    objs = []
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>")
    objs.append(b"<< /Length " + str(len(content)).encode() + b" >>\nstream\n" + content + b"\nendstream")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(bytes(out))


def make_docx(path: Path):
    doc_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:r><w:t>Product Brief: Marvis File Probe</w:t></w:r></w:p>
<w:p><w:r><w:t>Goal: test how the official client reads DOCX attachments.</w:t></w:r></w:p>
<w:p><w:r><w:t>Key point: the secret code is DOCX-2026-ALPHA.</w:t></w:r></w:p>
<w:sectPr/></w:body></w:document>"""
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("word/document.xml", doc_xml)


def make_xlsx(path: Path):
    def cell(ref, val):
        return f'<c r="{ref}" t="inlineStr"><is><t>{val}</t></is></c>'
    rows = [
        ("A1", "Month"), ("B1", "Revenue"), ("C1", "Cost"),
        ("A2", "Oct"), ("B2", "120"), ("C2", "80"),
        ("A3", "Nov"), ("B3", "150"), ("C3", "95"),
        ("A4", "Dec"), ("B4", "180"), ("C4", "110"),
    ]
    r1 = "".join(cell(ref, val) for ref, val in rows if ref.endswith("1"))
    r2 = "".join(cell(ref, val) for ref, val in rows if ref.endswith("2"))
    r3 = "".join(cell(ref, val) for ref, val in rows if ref.endswith("3"))
    r4 = "".join(cell(ref, val) for ref, val in rows if ref.endswith("4"))
    sheet = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData><row r="1">{r1}</row><row r="2">{r2}</row><row r="3">{r3}</row><row r="4">{r4}</row></sheetData>
</worksheet>"""
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""
    wb = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"""
    wb_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("xl/workbook.xml", wb)
        z.writestr("xl/_rels/workbook.xml.rels", wb_rels)
        z.writestr("xl/worksheets/sheet1.xml", sheet)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", default=str(Path(__file__).resolve().parents[2] / "_marvis_capture" / "sample-files"))
    args = ap.parse_args()
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)

    (out / "note.txt").write_text(
        "项目周报笔记（2026-12-29）\n"
        "- 本周完成：登录链路修复、524 uskey 纯 JS 化、发布 0.4.9。\n"
        "- 风险：官方客户端风控冷却期间请求会被本地拦截。\n"
        "- 下周计划：补充文件读取测试，观察不同模型槽位。\n"
        "- 关键数字：共 10 个模型槽位，默认路由为 main-auto。\n",
        encoding="utf-8",
    )
    (out / "report.md").write_text(
        "# 附件读取能力评估报告\n\n"
        "## 结论\n"
        "1. 官方客户端支持把本地文件作为消息附件发送。\n"
        "2. 文本类文件可直接读取， Office 文档通常会走文件解析工具。\n"
        "3. 图片可能进入视觉模型槽位。\n\n"
        "## 待办\n"
        "- 验证 CSV 汇总结果是否准确。\n"
        "- 检查 PDF 中的金额是否为 120 万美元。\n"
        "- 核对 DOCX 中的暗号为 DOCX-2026-ALPHA。\n",
        encoding="utf-8",
    )
    (out / "data.csv").write_text(
        "month,region,revenue,cost\n"
        "2026-10,华东,120,80\n"
        "2026-10,华南,90,60\n"
        "2026-11,华东,150,95\n"
        "2026-11,华南,110,70\n"
        "2026-12,华北,180,110\n",
        encoding="utf-8",
    )
    (out / "config.json").write_text(json.dumps({
        "service": "marvis-probe",
        "port": 8080,
        "env": "staging",
        "features": {"file_read": True, "vision": True, "tools": ["read_text", "file_agent"]},
        "limits": {"max_file_mb": 20, "timeout_sec": 30},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "script.py").write_text(
        "def average(values):\n"
        "    total = 0\n"
        "    for v in values:\n"
        "        total += v\n"
        "    return total / len(values)\n\n"
        "print(average([80, 90, 100]))\n",
        encoding="utf-8",
    )
    (out / "page.html").write_text(
        "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
        "<title>文件读取测试页</title></head><body>"
        "<h1>Marvis 附件测试页面</h1><p>本页面用于测试 HTML 文件附件读取。</p>"
        "<ul><li>标题：文件读取测试页</li><li>关键数字：42</li></ul></body></html>\n",
        encoding="utf-8",
    )
    (out / "产品需求.md").write_text(
        "# 需求：批量处理附件\n\n"
        "用户希望能够一次发送多个文件，并让助手总结要点、提取关键数字。\n"
        "验收标准：\n"
        "- 能读取 txt/md/csv/json/py/html 等文本文件。\n"
        "- 能识别 PDF、DOCX、XLSX、PNG 附件。\n"
        "- 回答中引用文件内的关键信息，不编造。\n",
        encoding="utf-8",
    )
    (out / "logs.txt").write_text(
        "\n".join(
            f"2026-12-29 03:{i:02d}:00 INFO worker-{i % 3} processed job={i} duration_ms={20 + i}"
            for i in range(20)
        ) + "\n",
        encoding="utf-8",
    )
    make_png(out / "sample.png")
    make_pdf(out / "invoice.pdf")
    make_docx(out / "brief.docx")
    make_xlsx(out / "budget.xlsx")
    print(f"sample files written to {out} ({len(list(out.iterdir()))} files)")


if __name__ == "__main__":
    main()
