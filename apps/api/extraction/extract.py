"""Read one immutable original from stdin; stdout is a bounded JSON result."""
import os
import io
import json
import re
import resource
from contextlib import ExitStack
import sys
import zipfile

# -I excludes the script directory; only load sibling modules from this installation.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ebook import chapters
from defusedxml import ElementTree as ET
from pypdf import PdfReader

MAX_INPUT = 64 * 1024 * 1024
MAX_XML = 8 * 1024 * 1024


class DocumentError(Exception):
    pass


def locations(data, extension):
    if extension == ".epub":
        yield from chapters(data)
    elif extension == ".pdf":
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise DocumentError("암호화된 PDF입니다.")
        # PDF outlines are optional. Corrupt destinations must not hide the text.
        try:
            outline = []
            pending = [iter(reader.outline)]
            while pending and len(outline) < 8:
                item = next(pending[-1], None)
                if item is None:
                    pending.pop()
                elif isinstance(item, list):
                    pending.append(iter(item))
                elif item.title and (page_index := reader.get_destination_page_number(item)) >= 0:
                    outline.append({"label": item.title[:160], "page": page_index + 1})
        except Exception:
            outline = []
        # Some ToUnicode streams inherit an Adobe character map with usecmap.
        # pypdf otherwise returns plausible nonempty text made of raw CID values.
        meta = reader.metadata or {}
        attribution = {key: meta[field].strip()[:300] for field, key in (("/Author","author"),("/Title","documentTitle"))
                       if isinstance(meta.get(field), str) and meta[field].strip()}
        with ExitStack() as stack:
            pdfium_doc = None
            for number, page in enumerate(reader.pages, 1):
                inherited = False

                def inspect_font(text, cm, tm, font, size):
                    nonlocal inherited
                    if not inherited and font and "/ToUnicode" in font:
                        mapping = font["/ToUnicode"]
                        if hasattr(mapping, "get_data"):
                            inherited = ("/UseCMap" in mapping or
                                         re.search(rb"/[\w.-]+\s+usecmap\b", mapping.get_data()) is not None)

                value = page.extract_text(visitor_text=inspect_font) or ""
                if inherited:
                    import pypdfium2
                    if pdfium_doc is None:
                        pdfium_doc = pypdfium2.PdfDocument(data)
                        stack.callback(pdfium_doc.close)
                    with ExitStack() as handles:
                        rendered = pdfium_doc[number - 1]
                        handles.callback(rendered.close)
                        text_page = rendered.get_textpage()
                        handles.callback(text_page.close)
                        value = text_page.get_text_bounded().replace("\r\n", "\n")
                if value.strip() and outline:
                    yield "page", number, value, {**attribution, "documentOutline": outline}
                    outline = []
                else:
                    yield "page", number, value, attribution
    elif extension == ".docx":
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            info = archive.getinfo("word/document.xml")
            if info.file_size > MAX_XML:
                raise DocumentError("DOCX 본문 크기 제한을 초과했습니다.")
            with archive.open(info) as source:
                root = ET.fromstring(source.read(MAX_XML + 1), forbid_dtd=True)
        namespace = root.tag.partition("}")[0] + "}"
        if namespace not in {
            "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}",
            "{http://purl.oclc.org/ooxml/wordprocessingml/main}",
        } or root.tag != namespace + "document":
            raise DocumentError("DOCX 본문 형식을 확인하세요.")
        body = root.find(namespace + "body")
        if body is None:
            raise DocumentError("DOCX 본문을 찾을 수 없습니다.")
        for number, para in enumerate(body.iter(namespace + "p"), 1):
            parts = []
            for node in para.iter():
                if node.tag == namespace + "t":
                    parts.append(node.text or "")
                elif node.tag == namespace + "tab":
                    parts.append("\t")
                elif node.tag in (namespace + "br", namespace + "cr"):
                    parts.append("\n")
            yield "paragraph", number, "".join(parts)
    elif extension in (".txt", ".md"):
        encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
        try:
            text = data.decode(encoding)
        except UnicodeDecodeError:
            text = data.decode("cp949")
        if "\x00" in text:
            raise DocumentError("지원하지 않는 텍스트 인코딩입니다.")
        for number, line in enumerate(text.splitlines(), 1):
            yield "line", number, line
    else:
        raise DocumentError("지원하지 않는 파일 형식입니다.")


def extract(data, extension):
    segments = []
    chars = 0
    for unit, number, raw, *source in locations(data, extension):
        value = raw.replace("\x00", "")
        if not value.strip():
            continue
        chars += len(value)
        if chars > 2_000_000:
            raise DocumentError("추출 가능한 본문 분량을 초과했습니다.")
        for offset in range(0, len(value), 3200):
            piece = value[offset:offset + 3200]
            prev = segments[-1] if segments else None
            if (unit == "line" and prev and number == prev["end"] + 1
                    and len(prev["text"]) + 1 + len(piece) <= 3200):
                prev["text"] += "\n" + piece
                prev["end"] = number
            else:
                if len(segments) >= 8192:
                    raise DocumentError("추출 가능한 출처 구간 수를 초과했습니다.")
                segments.append(dict(unit=unit, start=number, end=number, text=piece, **(source[0] if source else {})))
    return {"status": "ready" if segments else "empty", "segments": segments}


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_CPU, (25, 25))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (160 << 20, 160 << 20))
    try:
        data = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(data) > MAX_INPUT:
            raise DocumentError("원본 크기 제한을 초과했습니다.")
        if "--thumbnail" in sys.argv:
            from thumbnail import thumbnail
            result = {"image": thumbnail(data, sys.argv[1])}
        else:
            result = extract(data, sys.argv[1])
    except DocumentError as error:
        result = {"status": "failed", "reason": str(error)}
    except Exception:
        result = {"status": "failed", "reason": "원본 형식 또는 인코딩을 읽을 수 없습니다."}
    json.dump(result, sys.stdout, ensure_ascii=False)
