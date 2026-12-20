"""Conservative three-way merge. Never execute workbook formulas or macros."""

import difflib
import io
import json
import re
import sys
import zipfile
from defusedxml.minidom import parseString

LIMIT = 16 * 1024 * 1024
NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"


def require(value):
    if not value:
        raise ValueError("unsupported change")


class Conflict(Exception):
    pass


def merge_lines(base, draft, current, decisions=None):
    decisions = decisions or {}
    previews = []

    def lines(data):
        require(b"\0" not in data and len(data) <= 2 * 1024 * 1024)
        result = data.decode("utf-8").splitlines(keepends=True)
        require(len(result) <= 20000)
        return result

    original = lines(base)

    def changes(data):
        other = lines(data)
        result = []
        for op, i, j, k, l in difflib.SequenceMatcher(
            None, original, other, autojunk=False
        ).get_opcodes():
            if op == "equal":
                continue
            if op == "replace" and j - i == l - k:
                result.extend((i + n, i + n + 1, [other[k + n]]) for n in range(j - i))
            else:
                result.append((i, j, other[k:l]))
        return result

    ours, theirs = changes(draft), changes(current)
    conflicts = []
    combined = list(theirs)
    require(len(ours) * len(theirs) <= 1000000)
    for change in ours:
        if change in theirs:
            continue
        i, j, replacement = change
        overlaps = [
            (k, l, r)
            for k, l, r in theirs
            if max(i, k) < min(j, l)
            or i == j == k == l
            or i == j
            and k < i < l
            or k == l
            and i < k < j
        ]
        if overlaps:
            key = f"line:{i+1}:{max(i+1,j)}"
            simple = len(overlaps) == 1 and overlaps[0][:2] == (i, j)
            choice = decisions.get(key)
            if choice == "team":
                continue
            if choice == "draft" and simple:
                combined.remove(overlaps[0])
            else:
                conflicts.append({"line": i + 1, "endLine": max(i + 1, j)})
                previews.append(
                    dict(
                        key=key,
                        base="".join(original[i:j])[:400],
                        team="".join(overlaps[0][2])[:400],
                        draft="".join(replacement)[:400],
                        simple=simple,
                    )
                )
        combined.append(change)
    if conflicts:
        raise Conflict(conflicts, previews)
    for i, j, replacement in sorted(combined, reverse=True):
        original[i:j] = replacement
    return "".join(original).encode("utf-8")


def unpack(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        entries = z.infolist()
        require(len(entries) <= 2000 and len(set(z.namelist())) == len(entries))
        require(sum(i.file_size for i in entries) <= 32 * 1024 * 1024)
        require(
            not any(i.filename.lower().startswith("_xmlsignatures/") for i in entries)
        )
        return {item.filename: z.read(item) for item in entries}


def xml(data):
    require(len(data) <= 8 * 1024 * 1024)
    return parseString(data, forbid_dtd=True)


def elements(node, tag):
    return node.getElementsByTagNameNS(NS, tag)


def text(node):
    require(all(n.nodeType == n.TEXT_NODE for n in node.childNodes))
    return "".join(n.data for n in node.childNodes)


def strings(book):
    if "xl/sharedStrings.xml" not in book:
        return []
    doc = xml(book["xl/sharedStrings.xml"])
    values = []
    for item in elements(doc, "si"):
        require(len(item.childNodes) == 1 and item.firstChild.localName == "t")
        values.append(text(item.firstChild))
    return values


def worksheet(data, shared):
    doc = xml(data)
    require(doc.documentElement.namespaceURI == NS and not doc.documentElement.prefix)
    values = {}
    cells = {}
    for cell in elements(doc, "c"):
        key = cell.getAttribute("r")
        require(re.fullmatch("[A-Z]{1,3}[1-9][0-9]{0,6}", key) and key not in cells)
        cells[key] = cell
        kind = cell.getAttribute("t") or "n"
        formulas = elements(cell, "f")
        if formulas:
            # Cached results are not edits. Preserve the actual formula.
            for cached in list(elements(cell, "v")):
                cell.removeChild(cached)
            values[key] = ("formula", cell.toxml())
            continue
        if not cell.childNodes:
            values[key] = ("empty", "")
            continue
        require(len(cell.childNodes) == 1)
        child = cell.firstChild
        if kind == "inlineStr":
            require(
                child.localName == "is"
                and len(child.childNodes) == 1
                and child.firstChild.localName == "t"
            )
            value = text(child.firstChild)
        else:
            require(child.localName == "v" and kind in ("s", "b", "n"))
            value = text(child)
            if kind == "s":
                require(value.isdigit())
                value = shared[int(value)]
                kind = "inlineStr"
        values[key] = (kind, value)
    return doc, cells, values


def set_value(doc, cell, value):
    kind, raw = value
    require(kind in ("n", "b", "inlineStr", "empty"))
    for child in list(cell.childNodes):
        cell.removeChild(child)
    if cell.hasAttribute("t"):
        cell.removeAttribute("t")
    if kind == "empty":
        return
    if kind != "n":
        cell.setAttribute("t", kind)
    if kind == "inlineStr":
        # Inline text avoids changing other cells sharing a string index.
        parent = cell.appendChild(doc.createElementNS(NS, "is"))
        node = parent.appendChild(doc.createElementNS(NS, "t"))
        node.setAttribute("xml:space", "preserve")
    else:
        require(
            raw in ("0", "1")
            if kind == "b"
            else re.fullmatch(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?", raw)
        )
        node = cell.appendChild(doc.createElementNS(NS, "v"))
    node.appendChild(doc.createTextNode(raw))


def merge_workbooks(base, draft, current, decisions=None):
    decisions = decisions or {}
    previews = []
    books = [unpack(data) for data in (base, draft, current)]
    old, ours, latest = books
    require(old.keys() == ours.keys() == latest.keys())
    sheets = [
        name for name in old if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name)
    ]
    require(sheets)
    for key, data in old.items():
        if key not in sheets and key not in (
            "xl/sharedStrings.xml",
            "docProps/core.xml",
        ):
            require(ours[key] == data)
        if key == "xl/workbook.xml":

            def layout(raw):
                doc = xml(raw)
                for calc in elements(doc, "calcPr"):
                    if calc.hasAttribute("fullCalcOnLoad"):
                        calc.removeAttribute("fullCalcOnLoad")
                return doc.documentElement.toxml()

            require(layout(latest[key]) == layout(data))
        if key in ("xl/_rels/workbook.xml.rels", "xl/styles.xml"):
            require(latest[key] == data)
    workbook = xml(latest["xl/workbook.xml"])
    rels = xml(latest["xl/_rels/workbook.xml.rels"])
    targets = {
        r.getAttribute("Id"): r.getAttribute("Target")
        for r in rels.getElementsByTagName("Relationship")
    }
    names = {}
    for sheet in elements(workbook, "sheet"):
        target = targets[sheet.getAttribute("r:id")]
        names[target[1:] if target.startswith("/") else "xl/" + target] = (
            sheet.getAttribute("name")
        )
    shared = [strings(b) for b in books]
    conflicts = []
    changed = False
    for path in sheets:
        before, proposed, now = [worksheet(b[path], s) for b, s in zip(books, shared)]
        require(before[1].keys() == proposed[1].keys() == now[1].keys())
        for key, original in before[2].items():
            desired, actual = proposed[2][key], now[2][key]
            if original == desired or actual == desired:
                continue
            require(original[0] != "formula" and desired[0] != "formula")
            if actual != original:
                ref = f"{names.get(path,path)}!{key}"
                if decisions.get(ref) == "team":
                    continue
                if decisions.get(ref) != "draft" or actual[0] == "formula":
                    conflicts.append({"worksheet": names.get(path, path), "cell": key})
                    previews.append(
                        dict(
                            key=ref,
                            base=original[1][:400],
                            team=actual[1][:400],
                            draft=desired[1][:400],
                            simple=actual[0] != "formula",
                        )
                    )
                    continue
            set_value(now[0], now[1][key], desired)
            changed = True
        # Compare structure after removing only editable values. Refuse row,
        # style or formula changes instead of silently discarding them.
        for doc, cells, values in (before, proposed):
            for key, cell in cells.items():
                if values[key][0] != "formula":
                    set_value(doc, cell, ("empty", ""))
        require(before[0].toxml() == proposed[0].toxml())
        latest[path] = now[0].toxml(encoding="UTF-8")
    if conflicts:
        raise Conflict(conflicts, previews)
    if not changed:
        return current
    params = elements(workbook, "calcPr")
    if params and params[0].getAttribute("fullCalcOnLoad") != "1":
        params[0].setAttribute("fullCalcOnLoad", "1")
        latest["xl/workbook.xml"] = workbook.toxml(encoding="UTF-8")
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name, data in latest.items():
            z.writestr(name, data)
    return output.getvalue()


def edit_cells(base, request, current, decisions=None):
    """Apply exact value preconditions without exposing the package to the caller."""
    from decimal import Decimal

    plan = json.loads(request)
    require(0 < len(plan) <= 20)
    book = unpack(base)
    require(sum(map(len, book.values())) <= 8 * 1024**2)
    workbook = xml(book["xl/workbook.xml"])
    rels = xml(book["xl/_rels/workbook.xml.rels"])
    targets = {
        r.getAttribute("Id"): r.getAttribute("Target")
        for r in rels.getElementsByTagName("Relationship")
    }
    names = {}
    for sheet in elements(workbook, "sheet"):
        if sheet.getAttribute("state") not in ("", "visible"):
            continue
        target = targets[sheet.getAttribute("r:id")]
        path = target[1:] if target.startswith("/") else "xl/" + target
        require(sheet.getAttribute("name") not in names)
        names[sheet.getAttribute("name")] = path
    changed = {}
    seen = set()
    shared = strings(book)
    for item in plan:
        path = names[item["sheet"]]
        require(re.fullmatch(r"xl/worksheets/sheet[0-9]+\.xml", path))
        if path not in changed:
            changed[path] = worksheet(book[path], shared)
        doc, cells, values = changed[path]
        require(
            not elements(doc, "sheetProtection") and not elements(doc, "mergeCells")
        )
        key = item["cell"]
        require((path, key) not in seen)
        seen.add((path, key))
        kind, old = values[key]
        expected, value = item["expected"], item["value"]
        require(kind in ("n", "inlineStr"))
        if kind == "n":
            require(type(expected) in (int, float) and type(value) in (int, float))
            matches = Decimal(old) == Decimal(str(expected))
        else:
            require(isinstance(expected, str) and isinstance(value, str))
            require(not re.search(r"[\x00-\x08\x0b-\x1f]", value))
            matches = old == expected
        if not matches:
            raise Conflict([{"worksheet": item["sheet"], "cell": key}], [])
        set_value(doc, cells[key], (kind, str(value)))
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for key, raw in book.items():
            z.writestr(
                key, changed[key][0].toxml(encoding="UTF-8") if key in changed else raw
            )
    return merge_workbooks(base, output.getvalue(), current, decisions)


def edit_document(base, request, suffix, decisions=None):
    """Edit only unique text inside single Word/PowerPoint runs."""
    edits = json.loads(request)
    require(isinstance(edits, list) and len(edits) <= 20)
    require(suffix in (b".docx", b".pptx"))
    book = unpack(base)
    word = suffix == b".docx"
    namespace = "http://schemas.openxmlformats.org/" + (
        "wordprocessingml/2006/main" if word else "drawingml/2006/main"
    )
    parts = ["word/document.xml"] if word else sorted(
        (k for k in book if re.fullmatch(r"ppt/slides/slide[0-9]+[.]xml", k)),
        key=lambda k: int(re.search(r"[0-9]+", k)[0]),
    )
    require(parts and len(parts) <= 300)
    require(sum(len(book[k]) for k in parts) <= 6 * 1024 * 1024)
    for change in edits or [None]:
        lines, hits = [], []
        for key in parts:
            doc = xml(book[key])
            for para in doc.getElementsByTagNameNS(namespace, "p"):
                nodes = para.getElementsByTagNameNS(namespace, "t")
                line = "".join(text(node) for node in nodes)
                if line:
                    lines.append(line)
                if change:
                    before, after = change["before"], change["after"]
                    require(before and not re.search(r"[\x00-\x1f]", after))
                    if before in line:
                        require(line.find(before) == line.rfind(before))
                        targets = [n for n in nodes if before in text(n)]
                        require(len(targets) == 1 and not hits)
                        node = targets[0]
                        value = text(node).replace(before, after, 1)
                        while node.firstChild:
                            node.removeChild(node.firstChild)
                        node.appendChild(doc.createTextNode(value))
                        if value != value.strip():
                            node.setAttribute("xml:space", "preserve")
                        hits.append(key)
            if hits and hits[0] == key:
                book[key] = doc.toxml(encoding="UTF-8")
                xml(book[key]).unlink()
            doc.unlink()
        if not change:
            return "\n".join(lines).encode()
        require(len(hits) == 1)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for key, raw in book.items():
            z.writestr(key, raw)
    return out.getvalue()


def main():
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (8, 9))
    if sys.platform.startswith("linux"):
        memory_limit = (112 if sys.argv[1] in ("cells", "document") else 512) * 1024**2
        resource.setrlimit(resource.RLIMIT_AS, (memory_limit, memory_limit))
    try:
        sizes = [int(n) for n in sys.argv[2:]]
        require(len(sizes) == 3 and all(0 <= n <= LIMIT for n in sizes))
        parts = [sys.stdin.buffer.read(n) for n in sizes]
        require(list(map(len, parts)) == sizes)
        merge = {"document": edit_document, "cells": edit_cells, "workbook": merge_workbooks, "text": merge_lines}[
            sys.argv[1]
        ]
        result = merge(*parts, json.loads(sys.stdin.buffer.read(32768) or b"{}"))
        require(len(result) <= LIMIT)
        sys.stdout.buffer.write(b"OK\n" + result)
    except Conflict as e:
        items = e.args[0]
        print(
            json.dumps(
                {
                    "code": "CONTENT_CONFLICT",
                    "locations": items[:50],
                    "count": len(items),
                    "previews": e.args[1][:50],
                }
            )
        )
    except Exception:
        print('{"code":"COPY_REQUIRED"}')


if __name__ == "__main__":
    main()
