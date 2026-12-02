"""Generate synthetic documents for the multi-document MCP acceptance check."""
import base64
import io
import json
import zipfile
from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

def epub(number):
    output = io.BytesIO()
    with zipfile.ZipFile(Path(__file__).with_name("sample.epub")) as src, zipfile.ZipFile(output, "w") as dst:
        for name in src.namelist():
            data = src.read(name)
            if name == "book.opf":
                data = data.replace(b"</metadata>", b"<dc:creator>Cibo QA</dc:creator></metadata>")
                if number == 1:
                    data = data.replace(b'properties="cover-image"', b'properties=""')
            if name == "more.xhtml":
                example = " 5·18 이후 민주화 운동의 변화를 기록했다." if number == 2 else ""
                data = data.replace(b"<p>", f"<p>Robotics experiment {number}.{example} ".encode(), 1)
            dst.writestr(name, data)
    return output.getvalue()

def pdf():
    writer = PdfWriter()
    writer.add_metadata({"/Author":"Cibo QA"})
    page = writer.add_blank_page(width=400, height=500)
    writer.add_outline_item(title="Robotics reference", page_number=0)
    font = DictionaryObject({NameObject("/Type"):NameObject("/Font"), NameObject("/Subtype"):NameObject("/Type1"), NameObject("/BaseFont"):NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"):DictionaryObject({NameObject("/F1"):writer._add_object(font)})})
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 40 400 Td (Robotics reference guide) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    writer.add_blank_page(width=400, height=500)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()

print(json.dumps([base64.b64encode(data).decode() for data in [*(epub(i) for i in range(6)), pdf()]]))
