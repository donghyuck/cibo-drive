"""Inspect HWPX runs or patch exact text spans without reserializing XML."""
import io, json, re, sys, zipfile
from xml.parsers import expat
from xml.sax.saxutils import escape


def require(ok):
    if not ok:
        raise ValueError("Unsupported document or stale edit")


def runs(xml):
    xml.decode("utf-8")
    require(b"\0" not in xml)
    parser = expat.ParserCreate(namespace_separator="|")
    parser.StartDoctypeDeclHandler = lambda *_: require(False)
    parser.XmlDeclHandler = lambda _, enc, __: require(not enc or enc.lower() == "utf-8")
    stack, rows = [], []

    def start(name, attrs):
        require(len(stack) < 256)
        stack.append([name.split("|")[-1], parser.CurrentByteIndex, [], None])
        if stack[-1][0] == "cellAddr":
            for node in reversed(stack):
                if node[0] == "tc":
                    node[3] = [attrs.get("rowAddr"), attrs.get("colAddr")]
                    break

    def end(name):
        tag, pos, text, _ = stack.pop()
        if tag != "t" or not text:
            return
        stop = parser.CurrentByteIndex
        begin = xml.index(b">", pos, stop) + 1
        raw = xml[begin:stop]
        if b"<" not in raw and raw:
            cell = next((n[3] for n in reversed(stack) if n[0] == "tc"), None)
            rows.append((begin, stop, "".join(text), cell))
            require(len(rows) <= 50000)

    def chars(s):
        if stack and stack[-1][0] == "t":
            stack[-1][2].append(s)
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = chars
    parser.Parse(xml, True)
    return rows


def process(data, request):
    source = zipfile.ZipFile(io.BytesIO(data))
    names = source.namelist()
    require(len(names) == len(set(names)) <= 800)
    require(sum(i.file_size for i in source.infolist()) <= 32 * 1024**2)
    require(not any("signature" in n.lower() for n in names))
    require(source.read("mimetype").strip() == b"application/hwp+zip")
    sections = sorted(n for n in names if re.fullmatch(r"Contents/section\d+\.xml", n))
    require(sections)
    edits = request.get("edits", [])
    todo = {e["id"]: e for e in edits}
    require(len(todo) == len(edits))
    changed, result = {}, []
    offset = request.get("offset", 0)
    index = 0
    for part in sections:
        xml = source.read(part)
        patches = []
        for a, b, text, cell in runs(xml):
            if index in todo:
                e = todo.pop(index)
                require(text == e["before"] and text != e["after"])
                patches.append((a, b, escape(e["after"]).encode()))
            if offset <= index < offset + 40:
                result.append(dict(id=index, section=part, cell=cell, text=text[:1000], truncated=len(text)>1000))
            index += 1
        if patches:
            for a,b,value in reversed(patches):
                xml = xml[:a] + value + xml[b:]
            runs(xml)
            changed[part] = xml
    require(not todo)
    if not edits:
        return json.dumps(dict(rows=result, total=index, nextOffset=offset+40 if offset+40<index else None),ensure_ascii=False).encode()
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as dest:
        for info in source.infolist():
            original = source.read(info)
            dest.writestr(info, changed.get(info.filename, original))
    require(len(output.getvalue()) <= 16 * 1024**2)
    require(zipfile.ZipFile(output).testzip() is None)
    return output.getvalue()


if __name__ == "__main__":
    spec = json.loads(sys.stdin.buffer.readline(512000))
    sys.stdout.buffer.write(process(sys.stdin.buffer.read(), spec))
