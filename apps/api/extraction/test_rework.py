import io
import unittest
import zipfile

from rework import (
    edit_cells,
    Conflict,
    merge_lines,
    merge_workbooks,
    unpack,
    xml,
    elements,
    text,
)


def workbook(value=10, owner="Lee", formula="A1*2"):
    data = io.BytesIO()
    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    with zipfile.ZipFile(data, "w") as book:
        book.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{ns}" xmlns:r="urn:rel"><sheets><sheet name="일정" r:id="one"/></sheets><calcPr/></workbook>',
        )
        book.writestr(
            "xl/_rels/workbook.xml.rels",
            '<Relationships><Relationship Id="one" Target="worksheets/sheet1.xml"/></Relationships>',
        )
        book.writestr(
            "xl/worksheets/sheet1.xml",
            f'<worksheet xmlns="{ns}"><sheetData><row r="1"><c r="A1" s="2"><v>{value}</v></c><c r="B1"><f>{formula}</f><v>20</v></c><c r="C1" t="s"><v>0</v></c></row></sheetData></worksheet>',
        )
        book.writestr(
            "xl/sharedStrings.xml", f'<sst xmlns="{ns}"><si><t>{owner}</t></si></sst>'
        )
        book.writestr("xl/vbaProject.bin", b"test bytes")
    return data.getvalue()


class ReworkTest(unittest.TestCase):
    def test_native_cells(self):
        import json

        plan = [{"sheet": "일정", "cell": "A1", "expected": 10, "value": 12}]
        data = json.dumps(plan).encode()
        result = unpack(edit_cells(workbook(), data, workbook(owner="Jane")))
        self.assertIn(b"Jane", result["xl/sharedStrings.xml"])
        self.assertIn(b"<v>12</v>", result["xl/worksheets/sheet1.xml"])
        self.assertEqual(result["xl/vbaProject.bin"], b"test bytes")
        with self.assertRaises(Conflict):
            edit_cells(workbook(), data, workbook(13))
        with self.assertRaises(Conflict):
            edit_cells(workbook(13), data, workbook(13))
        plan[0]["cell"] = "B1"
        with self.assertRaises(ValueError):
            edit_cells(workbook(), json.dumps(plan).encode(), workbook())

    def test_lines(self):
        self.assertEqual(
            merge_lines(b"a\r\nb\r\n", b"A\r\nb\r\n", b"x\r\na\r\nB\r\n"),
            b"x\r\nA\r\nB\r\n",
        )
        with self.assertRaises(Conflict):
            merge_lines(b"a\nb", b"a\nx\nb", b"a\ny\nb")
        with self.assertRaises(ValueError):
            merge_lines(b"a", b"\x00", b"b")

    def test_workbook(self):
        merged = merge_workbooks(workbook(), workbook(12), workbook(owner="Kim"))
        parts = unpack(merged)
        sheet = xml(parts["xl/worksheets/sheet1.xml"])
        self.assertEqual(text(elements(sheet, "v")[0]), "12")
        self.assertEqual(elements(sheet, "c")[0].getAttribute("s"), "2")
        self.assertEqual(text(elements(sheet, "f")[0]), "A1*2")
        self.assertEqual(elements(elements(sheet, "c")[1], "v"), [])
        self.assertIn(b"Kim", parts["xl/sharedStrings.xml"])
        self.assertEqual(parts["xl/vbaProject.bin"], b"test bytes")
        with self.assertRaises(Conflict) as conflict:
            merge_workbooks(workbook(), workbook(13), merged)
        self.assertEqual(
            conflict.exception.args[0], [{"worksheet": "일정", "cell": "A1"}]
        )

    def test_unsupported_formula_and_shared_string(self):
        with self.assertRaises(ValueError):
            merge_workbooks(workbook(), workbook(formula="A1*3"), workbook(owner="Kim"))
        result = merge_workbooks(workbook(), workbook(owner="Park"), workbook(15))
        sheet = xml(unpack(result)["xl/worksheets/sheet1.xml"])
        self.assertEqual(text(elements(sheet, "t")[0]), "Park")
        self.assertEqual(text(elements(sheet, "v")[0]), "15")


if __name__ == "__main__":
    unittest.main()
