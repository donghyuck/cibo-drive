"""Read packaged EPUB resources only; never resolve URLs outside the book."""
import io
from html.entities import name2codepoint
import posixpath
import re
import zipfile
from urllib.parse import unquote, urlsplit
from defusedxml import ElementTree as ET

HTML_SPACE = re.compile(r'[ \t\r\n\f]+')

def text_node(value, verbatim):
    return (value or '') if verbatim else HTML_SPACE.sub(' ', value or '')

def resolve(base, href):
    url = urlsplit(href)
    path = unquote(url.path)
    if url.scheme or url.netloc or path.startswith("/") or "\\" in path:
        raise ValueError("external resource")
    result = posixpath.normpath(posixpath.join(posixpath.dirname(base), path)) if path else base
    if result == ".." or result.startswith("../"):
        raise ValueError("invalid resource path")
    return result, unquote(url.fragment)

def tag(node):
    return node.tag.rsplit("}", 1)[-1]

class Book:
    def __init__(self, archive):
        self.archive = archive
        self.remaining = 48 << 20
        root = self.xml("META-INF/container.xml").find(".//{*}rootfile")
        self.opf, _ = resolve("", root.attrib["full-path"])
        package = self.xml(self.opf)
        self.items = {item.attrib["id"]: item for item in package.findall("./{*}manifest/{*}item")}
        self.spine = package.find("./{*}spine")
        self.meta = package.find("./{*}metadata")

    def read(self, path):
        info = self.archive.getinfo(path)
        if info.file_size > min(8 << 20, self.remaining):
            raise ValueError("ebook too large")
        self.remaining -= info.file_size
        return self.archive.read(info)

    def xml(self, path):
        raw = self.read(path)
        # XHTML books often use named HTML entities from an external DTD.
        # Resolve known character names locally; never load that DTD.
        def entity(match):
            name = match[1].decode("ascii")
            number = name2codepoint.get(name)
            if number and name not in ("amp", "lt", "gt", "quot"):
                return f"&#{number};".encode("ascii")
            return match[0]
        raw = re.sub(rb"&([A-Za-z][A-Za-z0-9]{1,31});", entity, raw)
        return ET.fromstring(raw, forbid_entities=True, forbid_external=True)

    def item_path(self, item):
        return resolve(self.opf, item.attrib["href"])[0]

    def cover(self):
        for item in self.items.values():
            if "cover-image" in item.get("properties", "").split():
                return self.read(self.item_path(item))
        for meta in self.meta.findall("{*}meta") if self.meta is not None else []:
            if meta.get("name") == "cover" and meta.get("content") in self.items:
                return self.read(self.item_path(self.items[meta.get("content")]))
        return None

    def toc(self, item, is_nav):
        labels = {}
        if item is None:
            return labels
        path = self.item_path(item)
        root = self.xml(path)
        parents = {child: node for node in root.iter() for child in node}
        def add(node, href, title):
            if not href or not title.strip():
                return
            try:
                target = resolve(path, href)
            except ValueError:
                return
            chain = [" ".join(title.split())[:300]]
            parent = parents.get(node)
            while parent is not None:
                if is_nav and tag(parent) == "li":
                    label = next((c for c in parent if tag(c) in ("a", "span")), None)
                    if label is not None and label is not node:
                        chain.append(" ".join("".join(label.itertext()).split())[:300])
                elif not is_nav and tag(parent) == "navPoint":
                    chain.append(" ".join((parent.findtext("{*}navLabel/{*}text") or "").split())[:300])
                parent = parents.get(parent)
            labels.setdefault(target, [value for value in reversed(chain) if value])
        if is_nav:
            for nav in root.iterfind(".//{*}nav"):
                if "toc" in nav.get("{http://www.idpf.org/2007/ops}type", "").split():
                    for link in nav.iterfind(".//{*}a"):
                        add(link, link.get("href", ""), "".join(link.itertext()))
        else:
            for point in root.iterfind(".//{*}navPoint"):
                link = point.find("{*}content")
                if link is not None:
                    add(point, link.get("src", ""), point.findtext("{*}navLabel/{*}text") or "")
        return labels

    def sections(self):
        nav = next((i for i in self.items.values() if "nav" in i.get("properties","").split()), None)
        ncx = self.items.get(self.spine.get("toc"))
        # Keep historical boundaries even when a secondary TOC supplies more labels.
        labels = self.toc(nav, True) if nav is not None else self.toc(ncx, False)
        other = {}
        if nav is not None and ncx is not None:
            try:
                other = self.toc(ncx, False)
            except (KeyError, ValueError, ET.ParseError):
                pass
        book_title = " ".join((self.meta.findtext("{*}title") or "").split()) if self.meta is not None else ""
        def label_for(target, heading):
            for catalog in (labels, other):
                names = catalog.get(target) or []
                if names and names[-1] != book_title:
                    return names[-1], "toc", names
            return heading, "heading" if heading else "section", []

        inherited = []
        for ref in self.spine.findall("{*}itemref"):
            item = self.items[ref.attrib["idref"]]
            if item.get("media-type") not in ("application/xhtml+xml","text/html"): continue
            path = self.item_path(item)
            root = self.xml(path)
            body = root.find(".//{*}body")
            if body is None: continue
            title, source, toc_path = label_for((path, ""), "")
            if source == "toc":
                inherited = []
            projected = inherited
            parts = []
            anchor = ""
            def walk(n, verbatim=False):
                nonlocal title, anchor, parts, source, toc_path, projected, inherited
                kind = tag(n)
                verbatim = verbatim or kind == "pre"
                if kind in ("script","style","svg","iframe","object","nav","head","noscript") or "hidden" in n.attrib: return
                ident = n.get("id")
                if ident and (path,ident) in labels:
                    previous = "".join(parts).strip()
                    if previous:
                        yield current(path + ("#" + anchor if anchor else ""), previous)
                    parts = []
                    anchor = ident
                    title, source, toc_path = label_for((path, ident), "")
                    if source == "toc":
                        inherited = projected = []
                if source == "section" and kind in ("h1", "h2", "h3"):
                    heading = " ".join("".join(n.itertext()).split())[:300]
                    if heading and heading != book_title:
                        title, source = heading, "heading"
                if kind in ("p","div","section","li","br","tr","pre","h1","h2","h3","h4","h5","h6"): parts.append("\n")
                parts.append(text_node(n.text, verbatim))
                for child in n:
                    yield from walk(child, verbatim)
                    parts.append(text_node(child.tail, verbatim))
                if kind in ("p","li","tr","div","section","pre"): parts.append("\n")
            def current(href, value):
                if source == "section" and projected:
                    return projected[-1], href, value, "toc", projected
                return title, href, value, source, toc_path

            emitted = False
            for section in walk(body):
                emitted = True
                yield section
            value = "".join(parts).strip()
            if value:
                yield current(path + ("#" + anchor if anchor else ""), value)
            elif not emitted and source == "toc" and any(tag(n) in ("img", "image") for n in body.iter()):
                # Some publishers put the TOC target on an image-only plate.
                # Carry its label forward without inserting a new text segment.
                inherited = toc_path

def package_bibliography(meta):
    metadata = {}
    if meta is not None:
        dc = "{http://purl.org/dc/elements/1.1/}"
        publisher = (meta.findtext(dc + "publisher") or "").strip()[:160]
        if publisher:
            metadata["publisher"] = publisher
        identifiers = []
        candidates = []
        for identifier in meta.iterfind(dc + "identifier"):
            value = (identifier.text or "").strip()
            scheme = next((v for k, v in identifier.attrib.items() if k.rsplit("}", 1)[-1] == "scheme"), "")
            if len(value) > 64:
                continue
            named = scheme.casefold() == "isbn" or value.casefold().startswith("urn:isbn:") or identifier.get("id", "").casefold() == "isbn"
            if named and len(identifiers) < 8:
                identifiers.append(value)
            elif len(candidates) < 8 and re.fullmatch(r"(?:97[89][\d\s‐‑‒–—−-]+|[\d‐‑‒–—−-]{9,}[0-9Xx])", value):
                candidates.append(value)
        if candidates:
            metadata["isbnCandidates"] = candidates
        if identifiers:
            metadata["isbns"] = identifiers
    return metadata


def epub_bibliography(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return package_bibliography(Book(archive).meta)


def chapters(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        book = Book(archive)
        creators = book.meta.findall("{http://purl.org/dc/elements/1.1/}creator") if book.meta is not None else []
        authors = ", ".join(" ".join((c.text or "").split()) for c in creators if c.text)[:300]
        book_title = (book.meta.findtext("{http://purl.org/dc/elements/1.1/}title") or "").strip()[:300] if book.meta is not None else ""
        attribution = {key: value for key, value in (("author", authors), ("documentTitle", book_title)) if value}
        metadata = package_bibliography(book.meta)
        for number,(title,href,content,source,toc_path) in enumerate(book.sections(),1):
            text = "\n".join(line.strip() for line in content.splitlines() if line.strip())
            detail = {**attribution, "chapterTitle":title or f"구간 {number}", "titleSource":source, "tocPath":toc_path, "href":href[:1024]}
            if text and metadata:
                detail["epubMetadata"] = metadata
                metadata = {}
            yield "chapter",number,text,detail
