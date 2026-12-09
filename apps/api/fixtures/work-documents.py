"""Synthetic design and test documents for search/citation regression."""
import base64
import io
import json
import zipfile
from xml.sax.saxutils import escape
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


def design_pdf():
    writer = PdfWriter()
    writer.add_metadata({"/Title": "Service retry design"})
    writer.add_blank_page(width=520, height=560)
    writer.add_blank_page(width=520, height=560)
    font = writer._add_object(DictionaryObject({
        NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica"),
    }))
    for page, lines in zip(writer.pages, [
        ["Table of Contents", "Retry interval and maximum attempts ............... 2"],
        ["Retry every 12 seconds and stop after 4 attempts."],
    ]):
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        })
        stream = DecodedStreamObject()
        body = " T* ".join("(" + line + ") Tj" for line in lines)
        stream.set_data(("BT /F1 12 Tf 18 TL 36 505 Td " + body + " ET").encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def report_docx():
    kind = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    out = io.BytesIO()
    paras = ["목차", "검증 통과 조건 ................ 3", "검증은 연속 12회 요청에서 오류가 0건일 때 통과입니다."]
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml",
                         '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                         '<Override PartName="/word/document.xml" ContentType="' + kind + '.main+xml"/>'
                         '</Types>')
        archive.writestr("_rels/.rels",
                         '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
                         '</Relationships>')
        archive.writestr("word/document.xml",
                         '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                         + "".join(f"<w:p><w:r><w:t>{escape(p)}</w:t></w:r></w:p>" for p in paras)
                         + '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="4200"/></w:tblGrid><w:tr>'
                         + '<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>점검 항목</w:t></w:r></w:p></w:tc>'
                         + '<w:tc><w:p><w:r><w:t>확인 결과</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
                         + '<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:t>부록</w:t></w:r></w:p>'
                         + "</w:body></w:document>")
    return out.getvalue()


if __name__ == "__main__":
    print(json.dumps([base64.b64encode(data).decode() for data in [design_pdf(), report_docx()]]))
