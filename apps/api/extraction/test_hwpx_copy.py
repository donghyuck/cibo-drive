import io, json, unittest, zipfile
from hwpx_copy import process

class TestCopy(unittest.TestCase):
    def setUp(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out,'w') as z:
            z.writestr('mimetype','application/hwp+zip')
            z.writestr('Contents/header.xml','<styles/>')
            z.writestr('BinData/image.png',bytes(179800))
            self.xml = '<hp:sec xmlns:hp="urn:test"><hp:tc><hp:cellAddr rowAddr="1" colAddr="2"/><hp:run charPrIDRef="3"><hp:t>WAS</hp:t></hp:run></hp:tc>'+'<hp:t>LLM</hp:t>'*41+'</hp:sec>'
            z.writestr('Contents/section0.xml',self.xml)
        self.data=out.getvalue()

    def test_copy(self):
        view=json.loads(process(self.data,{}))
        self.assertEqual(view['rows'][0]['cell'],['1','2'])
        self.assertEqual(view['nextOffset'],40)
        self.assertEqual(len(json.loads(process(self.data,{'offset':40}))['rows']),2)
        result=process(self.data,{'edits':[dict(id=0,before='WAS',after='WAS & NAS'),dict(id=1,before='LLM',after='LLM + PostgreSQL')]})
        with zipfile.ZipFile(io.BytesIO(result)) as z, zipfile.ZipFile(io.BytesIO(self.data)) as old:
            self.assertEqual(z.namelist(),old.namelist())
            for n in z.namelist():
                self.assertEqual(z.read(n),old.read(n).replace(b'WAS',b'WAS &amp; NAS').replace(b'LLM',b'LLM + PostgreSQL',1))

    def test_reject(self):
        for edit in [dict(id=0,before='OTHER',after='x'),dict(id=99,before='LLM',after='x')]:
            with self.assertRaises(ValueError):
                process(self.data,{'edits':[edit]})
