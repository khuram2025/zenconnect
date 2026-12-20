#!/usr/bin/env python3
"""Synthetic knowledge base fixtures for tests/phase2p_test.sh (build plan P2-08).

  kb_fixtures.py docx|pdf|html <markdown file> <out file>

Turns a "# Title / ## Section / text" Markdown file into a Word (.docx), PDF or HTML file with the
same headings and text, standard library only. The PDF uses the built-in Helvetica font, so it holds
Latin text only (other letters become "?"); the HTML page has a menu, a footer and a script that a
reader must leave out.
"""
import html
import sys
import zipfile


def parse(path):
    title, blocks = "", []
    for line in open(path, encoding="utf-8"):
        line = line.rstrip("\n")
        if line.startswith("# ") and not title:
            title = line[2:].strip()
        elif line.startswith("## "):
            blocks.append(("h2", line[3:].strip()))
        elif line.strip():
            blocks.append(("p", line.strip()))
    return title, blocks


def docx(title, blocks, out):
    def para(style, text):
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        # split the text in two runs, as Word does
        half = len(text) // 2
        runs = "".join(f'<w:r><w:t xml:space="preserve">{html.escape(t)}</w:t></w:r>' for t in (text[:half], text[half:]) if t)
        return f"<w:p>{ppr}{runs}</w:p>"
    body = para("Title", title) + "".join(para("Heading2" if k == "h2" else "", t) for k, t in blocks)
    doc = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
           '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
           f"<w:body>{body}</w:body></w:document>")
    core = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            f'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{html.escape(title)}</dc:title></cp:coreProperties>')
    types = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
             '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
             '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
             '<Default Extension="xml" ContentType="application/xml"/>'
             '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
             '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>')
    rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            "</Relationships>")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", types)
        z.writestr("_rels/.rels", rels)
        z.writestr("word/document.xml", doc)
        z.writestr("docProps/core.xml", core)


def pdf(title, blocks, out):
    def esc(s):
        s = "".join(c if 32 <= ord(c) < 127 else "?" for c in s)
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    lines = [title, ""]
    for k, t in blocks:
        if k == "h2":
            lines += ["", t]
        else:
            words, cur = t.split(), ""
            for w in words:
                if len(cur) + len(w) + 1 > 85:
                    lines.append(cur)
                    cur = w
                else:
                    cur = f"{cur} {w}".strip()
            if cur:
                lines.append(cur)
    pages = [lines[i:i + 40] for i in range(0, len(lines), 40)] or [[title]]
    objs = []
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(len(pages)))
    objs.append("<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>")
    font = 3 + 2 * len(pages)
    for i, pg in enumerate(pages):
        text = "BT /F1 11 Tf 72 760 Td " + " ".join(f"({esc(l)}) Tj 0 -14 Td" for l in pg) + " ET"
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font} 0 R >> >> /Contents {4 + 2 * i} 0 R >>")
        objs.append(f"<< /Length {len(text)} >>\nstream\n{text}\nendstream")
    objs.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    objs.append(f"<< /Title ({esc(title)}) >>")
    data, offs = b"%PDF-1.4\n", []
    for n, o in enumerate(objs, 1):
        offs.append(len(data))
        data += f"{n} 0 obj\n{o}\nendobj\n".encode("latin-1")
    xref = len(data)
    data += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    data += "".join(f"{o:010d} 00000 n \n" for o in offs).encode()
    data += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R /Info {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    open(out, "wb").write(data)


def page(title, blocks, out):
    body = "".join(f"<h2>{html.escape(t)}</h2>" if k == "h2" else f"<p>{html.escape(t)}</p>" for k, t in blocks)
    open(out, "w", encoding="utf-8").write(
        f"<!doctype html><html><head><title>{html.escape(title)}</title><script>var menu = 'do not index';</script></head>"
        "<body><nav><a href='/'>Home</a> <a href='/shop'>Shop all products</a></nav>"
        f"<main><h1>{html.escape(title)}</h1>{body}</main><footer>Copyright Northwind demo. Cookie settings.</footer></body></html>")


if __name__ == "__main__":
    kind, src, dst = sys.argv[1:4]
    t, b = parse(src)
    {"docx": docx, "pdf": pdf, "html": page}[kind](t, b, dst)
