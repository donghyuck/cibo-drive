"""Read one immutable original from stdin; stdout is a bounded JSON result."""
import os
import io
import itertools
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

MAX_INPUT = 64 * 1024 * 1024
MAX_XML = 8 * 1024 * 1024


class DocumentError(Exception):
    pass


def pdfium_locations(data):
    from pypdfium2 import PdfDocument, PdfiumError, raw

    try:
        document = PdfDocument(data)
    except PdfiumError as error:
        if error.err_code in (raw.FPDF_ERR_PASSWORD, raw.FPDF_ERR_SECURITY):
            raise DocumentError("암호화된 PDF입니다.") from error
        raise

    with ExitStack() as resources:
        resources.callback(document.close)
        if raw.FPDF_GetSecurityHandlerRevision(document) >= 0:
            raise DocumentError("암호화된 PDF입니다.")
        outline = []
        try:
            for bookmark in itertools.islice(document.get_toc(), 128):
                title = bookmark.get_title()
                destination = bookmark.get_dest()
                index = destination.get_index() if destination else None
                if title and index is not None and index < len(document):
                    outline.append({"label": title[:160], "page": index + 1})
                if len(outline) >= 8:
                    break
        except Exception:
            outline = []
        meta = document.get_metadata_dict(skip_empty=True)
        attribution = {
            key: meta[field].strip()[:300]
            for field, key in (("Author", "author"), ("Title", "documentTitle"))
            if meta.get(field, "").strip()
        }
        for index in range(len(document)):
            with ExitStack() as handles:
                page = document[index]
                handles.callback(page.close)
                text_page = page.get_textpage()
                handles.callback(text_page.close)
                value = text_page.get_text_bounded(errors="strict").replace("\r\n", "\n")
            if value.strip() and outline:
                yield "page", index + 1, value, {**attribution, "documentOutline": outline}
                outline = []
            else:
                yield "page", index + 1, value, attribution


def pypdf_locations(data):
    from pypdf import PdfReader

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


def pptx_slides(data):
    # Follow presentation order, never external targets, notes or hidden slides.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        remaining = MAX_INPUT

        def xml(path):
            nonlocal remaining
            info = archive.getinfo(path)
            remaining -= info.file_size
            if remaining < 0 or info.file_size > MAX_XML:
                raise DocumentError("PPTX 본문 크기 제한을 초과했습니다.")
            return ET.fromstring(archive.read(info), forbid_dtd=True)

        presentation = xml("ppt/presentation.xml")
        relationships = xml("ppt/_rels/presentation.xml.rels")
        targets = {}
        for rel in relationships:
            if rel.get("TargetMode", "Internal") != "Internal" or not rel.get("Type", "").endswith("/slide"):
                continue
            target = rel.get("Target", "").removeprefix("/ppt/")
            if re.fullmatch(r"slides/[^/\\]+[.]xml", target):
                targets[rel.get("Id")] = "ppt/" + target
        slides = presentation.find("{*}sldIdLst")
        if slides is None or len(slides) > 8192:
            raise DocumentError("PPTX 슬라이드 목록을 확인하세요.")
        for number, item in enumerate(slides, 1):
            rid = next((v for k, v in item.attrib.items() if k.endswith("}id")), None)
            if not rid or rid not in targets:
                raise DocumentError("PPTX 슬라이드 연결을 확인하세요.")
            slide = xml(targets[rid])
            if slide.get("show", "1").lower() in ("0", "false", "off"):
                continue
            # Keep the original paragraph order and text. Attach the table
            # coordinates separately so older segment links remain valid.
            positions = {}
            for table, tbl in enumerate(slide.findall("./{*}cSld/{*}spTree//{*}tbl"), 1):
                for row, tr in enumerate(tbl.findall("{*}tr"), 1):
                    for col, tc in enumerate(tr.findall("{*}tc"), 1):
                        for para in tc.findall(".//{*}p"):
                            positions[para] = (table, row, col)
            lines, spans, pos = [], [], 0
            for para in slide.findall("./{*}cSld/{*}spTree//{*}p"):
                line = "".join(node.text or "" for node in para.findall(".//{*}t"))
                if line.strip():
                    if para in positions:
                        table, row, col = positions[para]
                        spans.append(dict(table=table, row=row, col=col, offset=pos, length=len(line)))
                    lines.append(line)
                    pos += len(line) + 1
            yield "page", number, "\n".join(lines), {"tableCells": spans} if spans else {}



def office_attachment(data, extension, wbs=False):
    # Never load external relationships, execute formulas, or expand archives on disk.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        remaining = MAX_INPUT

        def xml(path):
            nonlocal remaining
            info = archive.getinfo(path)
            remaining -= info.file_size
            if remaining < 0 or info.file_size > MAX_XML:
                raise DocumentError("첨부 문서의 압축 해제 범위를 초과했습니다.")
            return ET.fromstring(archive.read(info), forbid_dtd=True)

        if extension == ".hwpx":
            sections = sorted(
                (int(m[1]), name) for name in archive.namelist()
                if (m := re.fullmatch(r"Contents/section([0-9]+)\.xml", name))
            )
            number = 0
            for _, name in sections:
                for para in xml(name).iterfind(".//{*}p"):
                    number += 1
                    yield "paragraph", number, "".join(t.text or "" for t in para.findall("./{*}run/{*}t"))
            return

        def string(node):
            return "".join(t.text or "" for t in node.findall(".//{*}t"))

        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = [string(n) for n in xml("xl/sharedStrings.xml").findall("{*}si")]
        targets = {}
        for rel in xml("xl/_rels/workbook.xml.rels"):
            target = rel.get("Target", "").removeprefix("/xl/")
            if rel.get("TargetMode", "Internal") == "Internal" and re.fullmatch(r"worksheets/[^/\\]+\.xml", target):
                targets[rel.get("Id")] = "xl/" + target
        workbook = xml("xl/workbook.xml")
        props = workbook.find("{*}workbookPr")
        epoch = props is not None and props.get("date1904") in ("1", "true")
        for sheet in workbook.findall("./{*}sheets/{*}sheet"):
            rid = next((v for k, v in sheet.attrib.items() if k.endswith("}id")), None)
            if sheet.get("state", "visible") != "visible" or rid not in targets:
                continue
            worksheet = xml(targets[rid])
            hidden = [(int(col.get("min")), int(col.get("max")))
                      for col in worksheet.findall("./{*}cols/{*}col")
                      if col.get("hidden") in ("1", "true")]
            for row in worksheet.findall("./{*}sheetData/{*}row"):
                if row.get("hidden") in ("1", "true"):
                    continue
                fields = []
                cells = {}
                for cell in row.findall("{*}c"):
                    if hidden:
                        column = 0
                        for char in cell.get("r", ""):
                            if not "A" <= char <= "Z":
                                break
                            column = column * 26 + ord(char) - 64
                        if any(low <= column <= high for low, high in hidden):
                            continue
                    value = cell.findtext("{*}v") or ""
                    if cell.get("t") == "s":
                        value = strings[int(value)]
                    elif cell.get("t") == "inlineStr":
                        value = string(cell)
                    if wbs:
                        ref = cell.get("r", "")
                        match = re.fullmatch(r"([A-Z]{1,3})([1-9][0-9]*)", ref)
                        if not match or match[2] != row.get("r"):
                            raise DocumentError("Invalid cell address")
                        if value and cell.get("t") != "e":
                            cells[match[1]] = value[:500]
                        continue
                    if value:
                        fields.append(cell.get("r", "") + "=" + value)
                if wbs and cells:
                    yield dict(sheet=sheet.get("name"), row=int(row.get("r")), cells=cells, epoch=epoch)
                if fields:
                    name = sheet.get("name", "")
                    prefix = "[" + name + "] "
                    pos, spans = len(prefix), []
                    for field in fields:
                        ref = field.partition("=")[0]
                        if re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", ref):
                            spans.append(dict(address=ref, offset=pos, length=len(field)))
                        pos += len(field) + 3
                    yield "line", int(row.get("r", "1")), prefix + " | ".join(fields), dict(sheet=name, cells=spans)


def locations(data, extension, use_pypdf=False):
    if extension == ".epub":
        yield from chapters(data)
    elif extension == ".pdf":
        yield from (pypdf_locations(data) if use_pypdf else pdfium_locations(data))
    elif extension in (".xlsx", ".xlsm", ".hwpx"):
        if data.startswith(bytes.fromhex("d0cf11e0a1b11ae1")) and all(
            field.encode("utf-16le") in data for field in ("EncryptedPackage", "EncryptionInfo")
        ):
            raise DocumentError("암호화된 문서입니다.")
        with zipfile.ZipFile(io.BytesIO(data)) as container:
            if any(entry.flag_bits & 1 for entry in container.infolist()):
                raise DocumentError("암호화된 문서입니다.")
        yield from office_attachment(data, extension)
    elif extension == ".pptx":
        yield from pptx_slides(data)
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
    elif extension in (".txt", ".md", ".csv"):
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


def extract(data, extension, use_pypdf=False):
    segments = []
    chars = 0
    for unit, number, raw, *source in locations(data, extension, use_pypdf):
        value = raw.replace("\x00", "")
        if not value.strip():
            continue
        chars += len(value)
        if chars > 2_000_000:
            raise DocumentError("추출 가능한 본문 분량을 초과했습니다.")
        for offset in range(0, len(value), 3200):
            piece = value[offset:offset + 3200]
            details = dict(source[0]) if source else {}
            for key in ("cells", "tableCells"):
                if key not in details:
                    continue
                clipped = []
                for span in details[key]:
                    lo = max(offset, span["offset"])
                    hi = min(offset + len(piece), span["offset"] + span["length"])
                    if hi > lo:
                        clipped.append(dict(span, offset=lo-offset, length=hi-lo))
                details[key] = clipped
            prev = segments[-1] if segments else None
            if (unit == "line" and prev and number == prev["end"] + 1
                    and prev.get("sheet") == details.get("sheet")
                    and len(prev["text"]) + 1 + len(piece) <= 3200):
                if "cells" in details:
                    shift = len(prev["text"]) + 1
                    prev["cells"].extend(dict(c, offset=c["offset"] + shift) for c in details["cells"])
                prev["text"] += "\n" + piece
                prev["end"] = number
            else:
                if len(segments) >= 8192:
                    raise DocumentError("추출 가능한 출처 구간 수를 초과했습니다.")
                if offset > 0:
                    details.pop("epubMetadata", None)
                segments.append(dict(unit=unit, start=number, end=number, text=piece, **details))
    return {"status": "ready" if segments else "empty", "segments": segments}


def bibliography(data, extension):
    if extension == ".epub":
        from ebook import epub_bibliography
        return epub_bibliography(data)
    if extension != ".pdf":
        return {}
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        return {}
    pointer = reader.root_object.get("/Metadata")
    if pointer is None:
        return {}
    packet = pointer.get_object().get_data()
    if len(packet) > 1 << 20:
        return {}
    root = ET.fromstring(packet, forbid_entities=True, forbid_external=True)
    result = {}
    identifiers = []
    for element in root.iter():
        key = element.tag.rsplit("}", 1)[-1].casefold()
        value = " ".join(value.strip() for value in element.itertext() if value.strip())
        if key in ("identifier", "isbn") and len(value) <= 50 and len(identifiers) < 8:
            if key == "isbn" or value.casefold().startswith(("urn:isbn:", "isbn ")):
                identifiers.append(re.sub(r"^isbn\s+", "urn:isbn:", value, flags=re.I))
        if key == "publisher" and value and "publisher" not in result:
            result["publisher"] = value[:160]
    if identifiers:
        result["isbns"] = identifiers
    return result


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_CPU, (25, 25))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (160 << 20, 160 << 20))
    try:
        data = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(data) > MAX_INPUT:
            raise DocumentError("원본 크기 제한을 초과했습니다.")
        if "--wbs" in sys.argv:
            rows = list(itertools.islice(office_attachment(data, ".xlsx", True), 5001))
            if len(rows) > 5000:
                raise DocumentError("WBS row limit")
            result = {"rows": rows}
        elif "--thumbnail" in sys.argv:
            from thumbnail import thumbnail
            result = {"image": thumbnail(data, sys.argv[1])}
        elif "--bibliography" in sys.argv:
            result = {"bibliography": bibliography(data, sys.argv[1])}
        else:
            result = extract(data, sys.argv[1], "--pypdf" in sys.argv)
    except DocumentError as error:
        result = {"status": "failed", "reason": str(error)}
    except Exception:
        result = {
            "status": "failed",
            "reason": "원본 형식 또는 인코딩을 읽을 수 없습니다.",
            "retryable": sys.argv[1] == ".pdf" and "--thumbnail" not in sys.argv,
        }
    json.dump(result, sys.stdout, ensure_ascii=False)
