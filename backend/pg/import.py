import csv, io, json, sys, zipfile
from xml.etree import ElementTree as ET

data = sys.stdin.buffer.read()
if data.startswith(b"PK"):
    z = zipfile.ZipFile(io.BytesIO(data))
    if sum(x.file_size for x in z.infolist()) > 12_000_000:
        raise ValueError()
    def xml(name):
        raw = z.read(name)
        if b'<!' in raw or b'\0' in raw:
            raise ValueError()
        return ET.fromstring(raw)
    def text(node):
        return ''.join(e.text or '' for e in node.iter() if e.tag.endswith('}t'))
    strings = [text(x) for x in xml("xl/sharedStrings.xml")] if "xl/sharedStrings.xml" in z.namelist() else []
    records = []
    for row in xml("xl/worksheets/sheet1.xml").iterfind(".//{*}row"):
        c = row.find('{*}c')
        if c is None:
            continue
        v = c.findtext('{*}v', '')
        value = strings[int(v)] if c.get('t') == 's' else text(c) or v
        records.append((int(row.get('r')), value if c.get('r','')=='A'+row.get('r') else ''))
else:
    lines = data.decode('utf-8-sig').splitlines()
    delim = max(',;\t', key=lines[0].count)
    records = [(i, r[0]) for i,r in enumerate(csv.reader(lines, delimiter=delim), 1) if r]
if len(records)>10000:
    raise ValueError()
print(json.dumps(records))
