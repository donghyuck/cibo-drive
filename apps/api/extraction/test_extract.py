import io
import unittest
import zipfile
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, NumberObject, TextStringObject, NameObject, DecodedStreamObject, DictionaryObject
from extract import DocumentError, bibliography, extract


def pdf(operations):
    writer = PdfWriter()
    for data in operations:
        page = writer.add_blank_page(width=320, height=320)
        font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = DecodedStreamObject()
        stream.set_data(data)
        page[NameObject("/Contents")] = writer._add_object(stream)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


class SourceTests(unittest.TestCase):
    def test_mail_office_attachments(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as z:
            z.writestr("Contents/section0.xml", "<section><p><run><t>제안 일정</t></run></p></section>")
            z.writestr("xl/workbook.xml", '<workbook xmlns:r="rel"><sheets><sheet name="비용" r:id="one"/></sheets></workbook>')
            z.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="one" Target="worksheets/sheet1.xml"/></Relationships>')
            z.writestr("xl/sharedStrings.xml", '<sst><si><t>단가</t></si></sst>')
            z.writestr("xl/worksheets/sheet1.xml", '<worksheet><sheetData><row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>')
        self.assertEqual(extract(data.getvalue(), ".hwpx")["segments"][0]["text"], "제안 일정")
        self.assertEqual(extract(data.getvalue(), ".xlsx")["segments"][0]["text"], "[비용] A3=단가 | B3=2")

    def test_office_cell_coordinates_and_sheet_boundaries(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as z:
            z.writestr("xl/workbook.xml", '<workbook xmlns:r="rel"><sheets><sheet name="😀" r:id="one"/><sheet name="목록" r:id="two"/></sheets></workbook>')
            z.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="one" Target="worksheets/a.xml"/><Relationship Id="two" Target="worksheets/b.xml"/></Relationships>')
            z.writestr("xl/worksheets/a.xml", '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>😀제목</t></is></c></row></sheetData></worksheet>')
            z.writestr("xl/worksheets/b.xml", '<worksheet><sheetData><row r="2"><c r="A2"><v>3</v></c></row><row r="3"><c r="B3"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>')
        a, b = extract(book.getvalue(), ".xlsx")["segments"]
        self.assertEqual(a["sheet"], "😀")
        self.assertEqual(b["sheet"], "목록")
        cell = b["cells"][1]
        self.assertEqual(b["text"][cell["offset"]:cell["offset"]+cell["length"]], "B3=2")

    def test_spreadsheet_indexing(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("xl/workbook.xml", '<workbook xmlns:r="rel"><sheets><sheet name="집계" r:id="a"/><sheet name="보안" state="hidden" r:id="b"/></sheets></workbook>')
            z.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>')
            z.writestr("xl/worksheets/a.xml", '<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData><row r="1"><c r="A1"><f>1+1</f><v>2</v></c><c r="B1"><v>private</v></c></row><row r="2" hidden="1"><c r="A2"><v>private</v></c></row></sheetData></worksheet>')
            z.writestr("xl/vbaProject.bin", "never execute")
        for ext in [".xlsx", ".xlsm"]:
            self.assertEqual(extract(buf.getvalue(), ext)["segments"][0]["text"], "[집계] A1=2")
            encrypted = bytes.fromhex("d0cf11e0a1b11ae1") + "EncryptionInfo EncryptedPackage".encode("utf-16le")
            with self.assertRaisesRegex(DocumentError, "암호화"):
                extract(encrypted, ext)
        self.assertIn("단가", extract("단가,금액".encode("cp949"), ".csv")["segments"][0]["text"])

    def test_pdf_page_numbers_include_non_text_pages(self):
        graphic = b"0 0 100 100 re f"
        result = extract(pdf([graphic, b"BT /F1 12 Tf (page two) Tj ET"]), ".pdf")
        self.assertEqual(result["segments"], [dict(unit="page", start=2, end=2, text="page two")])
        self.assertEqual(extract(pdf([graphic]), ".pdf")["status"], "empty")

    def test_pdf_inherited_korea1_cmap(self):
        # These are Adobe-Korea1 character IDs, not Unicode code points.
        operations = b"BT /F1 12 Tf 10 100 Td <04b308bf0499073b> Tj ET"
        writer = PdfWriter(clone_from=io.BytesIO(pdf([b"", operations])))
        cmap = DecodedStreamObject()
        cmap.set_data(b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap "
                      b"/Adobe-Korea1-UCS2 usecmap /CMapType 2 def "
                      b"1 begincodespacerange <0000> <ffff> endcodespacerange endcmap end end")
        font = writer.pages[1]["/Resources"]["/Font"]["/F1"]
        descendant = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/CIDFontType2"),
            NameObject("/BaseFont"): NameObject("/TestKorean"),
            NameObject("/CIDSystemInfo"): DictionaryObject({
                NameObject("/Registry"): TextStringObject("Adobe"),
                NameObject("/Ordering"): TextStringObject("Korea1"),
                NameObject("/Supplement"): NumberObject(1),
            }),
        })
        font.update({NameObject("/Subtype"): NameObject("/Type0"),
                     NameObject("/Encoding"): NameObject("/Identity-H"),
                     NameObject("/DescendantFonts"): ArrayObject([writer._add_object(descendant)]),
                     NameObject("/ToUnicode"): writer._add_object(cmap)})
        buf = io.BytesIO()
        writer.write(buf)
        result = extract(buf.getvalue(), ".pdf")
        self.assertEqual(result["segments"], [dict(unit="page", start=2, end=2, text="구성관리")])

    def test_pdf_metadata_and_outline_match_fallback(self):
        writer = PdfWriter(clone_from=io.BytesIO(pdf([
            b"0 0 100 100 re f",
            b"BT /F1 12 Tf 10 100 Td (synthetic evidence) Tj ET",
        ])))
        writer.add_metadata({"/Author": "Fixture author", "/Title": "Fixture title"})
        writer.add_outline_item(title="Evidence", page_number=1)
        buf = io.BytesIO()
        writer.write(buf)
        expected = {
            "status": "ready",
            "segments": [{
                "unit": "page", "start": 2, "end": 2, "text": "synthetic evidence",
                "author": "Fixture author", "documentTitle": "Fixture title",
                "documentOutline": [{"label": "Evidence", "page": 2}],
            }],
        }
        for use_pypdf in (False, True):
            with self.subTest(use_pypdf=use_pypdf):
                self.assertEqual(extract(buf.getvalue(), ".pdf", use_pypdf), expected)

    def test_encrypted_pdf_reports_existing_reason(self):
        for password in ("fixture-password", ""):
            with self.subTest(empty_password=not password):
                writer = PdfWriter(clone_from=io.BytesIO(pdf([b""])))
                writer.encrypt(password)
                buf = io.BytesIO()
                writer.write(buf)
                with self.assertRaisesRegex(DocumentError, "암호화된 PDF"):
                    extract(buf.getvalue(), ".pdf")

    def test_docx_body_paragraph_numbers_include_blanks_and_tables(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/><w:tbl><w:tr><w:tc><w:p><w:r><w:t>본문</w:t><w:tab/><w:t>둘</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
        self.assertEqual(extract(buf.getvalue(), ".docx")["segments"], [dict(unit="paragraph",start=2,end=2,text="본문\t둘")])

    def test_epub2_ncx_spine_order_and_safe_text(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as archive:
            archive.writestr("META-INF/container.xml", '<container><rootfile full-path="OPS/package.opf"/></container>')
            archive.writestr("OPS/package.opf", '<package><metadata/><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="toc.ncx"/></manifest><spine toc="toc"><itemref idref="b"/><itemref idref="a"/></spine></package>')
            archive.writestr("OPS/toc.ncx", '<ncx><navPoint><navLabel><text>첫 장</text></navLabel><content src="b.xhtml#one"/></navPoint></ncx>')
            archive.writestr("OPS/b.xhtml", '<html><body><p id="one">첫&nbsp;본문</p><script>hidden</script></body></html>')
            archive.writestr("OPS/a.xhtml", '<html><body><h1>다음</h1><p>둘</p></body></html>')
        parts = extract(book.getvalue(), ".epub")["segments"]
        self.assertEqual([(s["start"],s["chapterTitle"],s["href"]) for s in parts], [(1,"첫 장","OPS/b.xhtml#one"),(2,"다음","OPS/a.xhtml")])
        self.assertEqual(parts[0]["text"], "첫\xa0본문")

    def test_epub_embedded_isbn_preserved_on_first_body_segment(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as archive:
            archive.writestr("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
            archive.writestr("book.opf", '<package xmlns:dc="http://purl.org/dc/elements/1.1/">'
                '<metadata><dc:identifier>urn:isbn:9781633436114</dc:identifier>'
                '<dc:identifier id="pub-identifier">9781098175511</dc:identifier>'
                '<dc:identifier id="isbn">9788950900489</dc:identifier>'
                '<dc:identifier>urn:uuid:1234</dc:identifier><dc:publisher>출판사</dc:publisher></metadata>'
                '<manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest>'
                '<spine><itemref idref="body"/></spine></package>')
            archive.writestr("body.xhtml", '<html><body><p>' + "본문" * 1700 + '</p></body></html>')
        segments = extract(book.getvalue(), ".epub")["segments"]
        self.assertEqual(segments[0]["epubMetadata"], {"publisher": "출판사", "isbns": ["urn:isbn:9781633436114", "9788950900489"], "isbnCandidates": ["9781098175511"]})
        self.assertNotIn("epubMetadata", segments[1])
        self.assertEqual(bibliography(book.getvalue(), ".epub"), segments[0]["epubMetadata"])

    def test_pdf_xmp_bibliography_does_not_require_page_extraction(self):
        writer = PdfWriter()
        writer.add_blank_page(width=320, height=320)
        packet = DecodedStreamObject()
        packet.set_data(b'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            b'<rdf:Description><dc:identifier>ISBN 9781098176501</dc:identifier>'
            b'<dc:publisher><rdf:Bag><rdf:li>Publisher</rdf:li></rdf:Bag></dc:publisher></rdf:Description></rdf:RDF>')
        writer.root_object[NameObject("/Metadata")] = writer._add_object(packet)
        output = io.BytesIO()
        writer.write(output)
        self.assertEqual(bibliography(output.getvalue(), ".pdf"), {"publisher": "Publisher", "isbns": ["urn:isbn:9781098176501"]})


    def test_epub_inline_whitespace_does_not_create_visible_lines(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as archive:
            archive.writestr("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
            archive.writestr("book.opf", '<package><metadata/><manifest>'
                '<item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>'
                '</manifest><spine><itemref idref="body"/></spine></package>')
            archive.writestr("body.xhtml", """
                <html><body><p>전자책 발행 <span>2016</span>
                    <span>년</span>
                    <span>05</span><span>월</span> <span>13</span><span>일</span></p>
                <p>연락처 <span>02</span>
                    <span>–</span>
                    <span>325</span><span>–</span><span>5544</span><br/>별도 안내</p>
                <pre>첫 줄
                둘째 줄</pre></body></html>
            """)
        [part] = extract(book.getvalue(), ".epub")["segments"]
        self.assertEqual(part["text"], "전자책 발행 2016 년 05월 13일\n연락처 02 – 325–5544\n별도 안내\n첫 줄\n둘째 줄")

    def test_toc_provenance_and_legacy_link_coordinates(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as archive:
            archive.writestr("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
            archive.writestr("book.opf", '<package><metadata><title>합성 책</title></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/><item id="d" href="d.xhtml" media-type="application/xhtml+xml"/><item id="ncx" href="old.ncx"/></manifest><spine toc="ncx"><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/><itemref idref="d"/></spine></package>')
            archive.writestr("nav.xhtml", '<html xmlns:epub="http://www.idpf.org/2007/ops"><nav epub:type="toc"><ol><li><a href="a.xhtml">1장 준비</a><ol><li><a href="a.xhtml#s">도구 선택</a></li></ol></li></ol></nav></html>')
            archive.writestr("old.ncx", '<ncx><navPoint><navLabel><text>2장 연습</text></navLabel><content src="b.xhtml"/></navPoint></ncx>')
            archive.writestr("a.xhtml", '<html><body><p>준비물</p><p id="s">🧭 한글 근거</p></body></html>')
            archive.writestr("b.xhtml", '<html><head><title>합성 책</title></head><body><p>연습문제</p></body></html>')
            archive.writestr("c.xhtml", '<html><head><title>합성 책</title></head><body><h1>합성 책</h1><h2>후기</h2><p>끝</p></body></html>')
            archive.writestr("d.xhtml", '<html><head><title>합성 책</title></head><body><p>판권</p></body></html>')
        parts = extract(book.getvalue(), ".epub")["segments"]
        self.assertEqual([(p["start"],p["href"]) for p in parts], list(enumerate(
            ["a.xhtml","a.xhtml#s","b.xhtml","c.xhtml","d.xhtml"], 1)))
        self.assertEqual(parts[1]["text"], "🧭 한글 근거")
        self.assertEqual(parts[1]["tocPath"], ["1장 준비","도구 선택"])
        self.assertEqual([(p["chapterTitle"],p["titleSource"]) for p in parts[2:]],
                         [("2장 연습","toc"),("후기","heading"),("구간 5","section")])

    def test_image_only_toc_target_labels_following_text_without_moving_it(self):
        book = io.BytesIO()
        with zipfile.ZipFile(book, "w") as archive:
            archive.writestr("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
            archive.writestr("book.opf", '<package><metadata/><manifest>'
                '<item id="toc" href="toc.ncx"/><item id="plate" href="plate.xhtml" media-type="application/xhtml+xml"/>'
                '<item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>'
                '</manifest><spine toc="toc"><itemref idref="plate"/><itemref idref="body"/></spine></package>')
            archive.writestr("toc.ncx", '<ncx><navMap><navPoint><navLabel><text>1장 실습</text></navLabel>'
                '<content src="plate.xhtml"/></navPoint></navMap></ncx>')
            archive.writestr("plate.xhtml", '<html><body><img src="cover.png" alt="실습"/></body></html>')
            archive.writestr("body.xhtml", '<html><body><p>🧭 기존 인용 구절</p></body></html>')
        [part] = extract(book.getvalue(), ".epub")["segments"]
        self.assertEqual((part["start"], part["href"], part["text"]), (1, "body.xhtml", "🧭 기존 인용 구절"))
        self.assertEqual(part["tocPath"], ["1장 실습"])

    def test_text_and_markdown_line_ranges(self):
        for extension, encoding in [(".txt","utf-16"),(".md","utf-8-sig")]:
            sections = extract("\r\n# 제목\r\n한글\r\n\r\n끝".encode(encoding),extension)["segments"]
            self.assertEqual([(s["start"],s["end"],s["text"]) for s in sections], [(2,3,"# 제목\n한글"),(5,5,"끝")])


if __name__ == "__main__":
    unittest.main()
